/**
 * Queue, Curriculum, External Sync, Schedule Negotiation & Reading Summary Service
 * (Cognitive Harness 2.0, §3.3, §5.1, §8).
 *
 * Orchestrates authoritative ledger reads/writes (`CurriculumStore`, `EpistemicStore`,
 * `HypergraphStore`), `withLedgerWriteLock`, pure `src/core/scheduler` solvers, and
 * the stateless `negotiateSchedulePatch` agent seam.
 */

import {
	applySchedulePatch,
	DEFAULT_DAILY_BUDGET_MINUTES,
	previewSchedulePatch,
	replayEpistemicState,
	resolveTombstoneChain,
	simulateHorizonFeasibility,
	solveDailyQueue,
	type CourseScope,
	type CrossScopeEdge,
	type CurriculumState,
	type DailyQueueResult,
	type EnergyLevel,
	type EpistemicEvent,
	type Milestone,
	type MilestoneForecast,
	type NaturalChapter,
	type QueueItem,
	type ScheduleConstraint,
	type SchedulePatch,
	type SchedulePatchPreview,
	type ScopedGraphNode,
	type Term,
	type TombstoneEntry,
	type TriageProposal,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import type {
	CurriculumStore,
	EpistemicStore,
	GraphStore,
	HypergraphStore,
	SettingsStore,
} from "../core/ports.ts";
import { resolveSettings } from "../core/settings-resolution.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import {
	evaluateSectionReadingSummary,
	type SectionReadingEvaluationResult,
	type SectionReadingProposition,
	type SectionSummaryEvaluateFn,
	type SectionSummaryEvaluatorOutput,
} from "../agent/consolidation/reading-summary.ts";
import {
	negotiateSchedulePatch,
	parseAndValidateSchedulePatch,
	ScheduleNegotiationError,
	type RunSubagentFn,
} from "../agent/schedule-negotiator.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
export { ScheduleNegotiationError };
import { stores, withLedgerWriteLock } from "./stores.ts";

export interface CodeDefenseSummary {
	pendingHotspots: number;
	recentSnapshots: number;
	projects: Array<{ projectId: string; name: string; pendingHotspots: number }>;
	message: string | null;
	latestSnapshotId?: string;
}

export interface QueueReadHookResult {
	codeDefenseSummary?: CodeDefenseSummary;
}

export type OnBeforeQueueReadHook = () =>
	| Promise<QueueReadHookResult | void>
	| QueueReadHookResult
	| void;

export interface QueueServiceDeps {
	graphStore?: HypergraphStore | GraphStore;
	epistemicStore?: EpistemicStore;
	curriculumStore?: CurriculumStore;
	settingsStore?: SettingsStore;
	writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
	onBeforeQueueRead?: OnBeforeQueueReadHook;
	engine?: PiEngine;
	runSubagentFn?: RunSubagentFn;
	evaluateReadingSummaryFn?: SectionSummaryEvaluateFn;
}

export interface CurriculumOverview {
	terms: Term[];
	courses: CourseScope[];
	chapters: NaturalChapter[];
	milestones: Milestone[];
	constraints: ScheduleConstraint[];
	patches: SchedulePatch[];
	deferredNodeIdsByCourse: Record<string, string[]>;
}

export interface SaveCurriculumInput {
	terms?: Term[];
	courses?: CourseScope[];
	chapters?: NaturalChapter[];
	milestones?: Milestone[];
	constraints?: ScheduleConstraint[];
	patches?: SchedulePatch[];
	deferredNodeIdsByCourse?: Record<string, string[]>;
}

export interface GetTodayQueueOptions {
	budgetMinutes?: number;
	energyLevel?: EnergyLevel;
	nowMs?: number;
	horizonDays?: number;
	onBeforeQueueRead?: OnBeforeQueueReadHook;
}

export interface ExternalSyncPrompt {
	pendingChapters: Array<{
		chapterId: string;
		courseId: string;
		title: string;
		targetDate: string;
		nodeCount: number;
	}>;
	message: string;
}

export interface TodayQueueResponse {
	items: QueueItem[];
	totalMinutes: number;
	budgetMinutes: number;
	remainingMinutes: number;
	energyLevel: number;
	blockedByConstraints: string[];
	outerFringeCount: number;
	skippedNodeIds: string[];
	triageProposal: TriageProposal | null;
	externalSyncPrompt: ExternalSyncPrompt | null;
	codeDefenseSummary: CodeDefenseSummary;
	horizonFeasible: boolean;
	milestoneForecasts: MilestoneForecast[];
	/** courseId → the user's course title, so surfaces never show a slug. */
	courseTitles: Record<string, string>;
}

export interface ConfirmExternalChapterInput {
	chapterId: string;
	action?: "confirm" | "skip" | "defer";
	exceptionNote?: string;
	nowIso?: string;
}

export interface ConfirmExternalChapterResult {
	ok: true;
	chapterId: string;
	courseId: string;
	action: "confirm" | "skip" | "defer";
	updatedNodeIds: string[];
	appendedEvents: number;
	exceptionNote?: string;
}

export interface NegotiateScheduleInput {
	action: "preview" | "apply";
	userRequest?: string;
	patch?: SchedulePatch;
	horizonDays?: number;
	dailyBudgetMinutes?: number;
	nowMs?: number;
}

export interface NegotiateScheduleResult {
	action: "preview" | "apply";
	patch: SchedulePatch;
	preview: SchedulePatchPreview;
	curriculum?: CurriculumState;
}

export interface SubmitSectionReadingSummaryInput {
	nodeId?: string;
	nodeIds?: string[];
	chapterId?: string;
	courseId?: string;
	summaryText: string;
	keyPoints?: string[];
	confidence?: number;
	chatId?: string;
	nowIso?: string;
	skipLlmEvaluation?: boolean;
}

export interface SubmitSectionReadingSummaryEvaluation {
	mode: "llm" | "deterministic";
	coveredPoints: string[];
	missedPoints: string[];
	followUpPrompt: string | null;
}

export interface SubmitSectionReadingSummaryResult {
	ok: true;
	recordedEvents: number;
	nodeIds: string[];
	chapterId?: string;
	courseId?: string;
	summaryLength: number;
	recordedAt: string;
	evaluation: SubmitSectionReadingSummaryEvaluation;
}

export class QueueServiceError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(message: string, status = 400, code = "bad_request") {
		super(message);
		this.name = "QueueServiceError";
		this.status = status;
		this.code = code;
	}
}

interface GlobalQueueHookState {
	__dtudyOnBeforeQueueRead?: OnBeforeQueueReadHook;
}

/** Registers a process-global pre-queue-read hook (reserved for Phase 3 `inbox/` lazy checks). */
export function registerQueueReadHook(hook: OnBeforeQueueReadHook | undefined): void {
	const g = globalThis as typeof globalThis & GlobalQueueHookState;
	g.__dtudyOnBeforeQueueRead = hook;
}

function getRegisteredQueueReadHook(): OnBeforeQueueReadHook | undefined {
	return (globalThis as typeof globalThis & GlobalQueueHookState).__dtudyOnBeforeQueueRead;
}

function resolveDeps(deps: QueueServiceDeps = {}) {
	return {
		graphStore: deps.graphStore ?? stores.graphStore,
		epistemicStore: deps.epistemicStore ?? stores.epistemicStore,
		curriculumStore: deps.curriculumStore ?? stores.curriculumStore,
		settingsStore: deps.settingsStore ?? stores.settingsStore,
		writeLock: deps.writeLock ?? withLedgerWriteLock,
		onBeforeQueueRead: deps.onBeforeQueueRead,
		engine: deps.engine,
		runSubagentFn: deps.runSubagentFn,
		evaluateReadingSummaryFn: deps.evaluateReadingSummaryFn,
	};
}

function readHypergraphData(graphStore: HypergraphStore | GraphStore): {
	nodes: ScopedGraphNode[];
	chains: ReturnType<GraphStore["readChains"]>;
	crossEdges: CrossScopeEdge[];
	tombstones: TombstoneEntry[];
} {
	const nodes: ScopedGraphNode[] =
		"readScopedNodes" in graphStore && typeof graphStore.readScopedNodes === "function"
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
		"readCrossEdges" in graphStore && typeof graphStore.readCrossEdges === "function"
			? graphStore.readCrossEdges()
			: [];
	const tombstones =
		"readTombstones" in graphStore && typeof graphStore.readTombstones === "function"
			? graphStore.readTombstones()
			: [];

	return { nodes, chains, crossEdges, tombstones };
}

function resolveDailyBudget(
	requested: number | undefined,
	terms: ReadonlyArray<Term>,
): number {
	if (typeof requested === "number" && Number.isFinite(requested) && requested >= 0) {
		return Math.round(requested);
	}
	const activeTerm = terms.find((t) => t.active) ?? terms[0];
	if (
		activeTerm &&
		typeof activeTerm.dailyBudgetMinutes === "number" &&
		Number.isFinite(activeTerm.dailyBudgetMinutes)
	) {
		return Math.max(0, Math.round(activeTerm.dailyBudgetMinutes));
	}
	return DEFAULT_DAILY_BUDGET_MINUTES;
}

function resolveStrongEngine(settingsStore: SettingsStore): PiEngine {
	const effective = resolveSettings(settingsStore.readSettings());
	const strong = effective.models.strong;
	if (!strong) {
		throw new QueueServiceError(
			"No strong model slot configured for schedule negotiation",
			503,
			"models_not_configured",
		);
	}
	return piEngineForSpec(strong, true);
}

/**
 * Reads the complete L0/L1 curriculum skeleton and active schedule constraints/patches.
 */
export function getCurriculumOverview(deps: QueueServiceDeps = {}): CurriculumOverview {
	const { curriculumStore } = resolveDeps(deps);
	const terms = curriculumStore.readTerms();
	const coursesSnap = curriculumStore.readCourses();
	const constraintsSnap = curriculumStore.readConstraints();
	return {
		terms,
		courses: coursesSnap.courses,
		chapters: coursesSnap.chapters,
		milestones: coursesSnap.milestones,
		constraints: constraintsSnap.constraints,
		patches: constraintsSnap.patches,
		deferredNodeIdsByCourse: coursesSnap.deferredNodeIdsByCourse ?? {},
	};
}

/**
 * Atomically updates any provided curriculum slices inside `withLedgerWriteLock`
 * and broadcasts `"curriculum-changed"` and `"queue-changed"`.
 */
export async function saveCurriculumData(
	input: SaveCurriculumInput,
	deps: QueueServiceDeps = {},
): Promise<CurriculumOverview> {
	const { curriculumStore, writeLock } = resolveDeps(deps);
	const overview = await writeLock(() => {
		if (input.terms !== undefined) {
			curriculumStore.writeTerms(input.terms);
		}
		if (
			input.courses !== undefined ||
			input.chapters !== undefined ||
			input.milestones !== undefined ||
			input.deferredNodeIdsByCourse !== undefined
		) {
			const current = curriculumStore.readCourses();
			curriculumStore.writeCourses({
				courses: input.courses ?? current.courses,
				chapters: input.chapters ?? current.chapters,
				milestones: input.milestones ?? current.milestones,
				deferredNodeIdsByCourse:
					input.deferredNodeIdsByCourse ?? current.deferredNodeIdsByCourse ?? {},
			});
		}
		if (input.constraints !== undefined || input.patches !== undefined) {
			const current = curriculumStore.readConstraints();
			curriculumStore.writeConstraints({
				constraints: input.constraints ?? current.constraints,
				patches: input.patches ?? current.patches,
			});
		}
		return getCurriculumOverview({ curriculumStore });
	});

	emit("curriculum-changed", {});
	emit("queue-changed", {});
	return overview;
}

/**
 * Computes Today Queue, MPC feasibility & Triage proposal, external-chapter sync
 * prompt, and Code Defense summary after invoking any pre-read `inbox/` hook.
 */
export async function getTodayQueue(
	options: GetTodayQueueOptions = {},
	deps: QueueServiceDeps = {},
): Promise<TodayQueueResponse> {
	const resolved = resolveDeps(deps);
	const hook =
		options.onBeforeQueueRead ?? resolved.onBeforeQueueRead ?? getRegisteredQueueReadHook();
	let hookResult: QueueReadHookResult | void = undefined;
	if (hook) {
		hookResult = await hook();
	}

	const nowMs = options.nowMs ?? Date.now();
	const { nodes, chains, crossEdges, tombstones } = readHypergraphData(resolved.graphStore);
	const events = resolved.epistemicStore.readEvents();
	const states = replayEpistemicState(events, tombstones, crossEdges, nowMs);
	const state = resolved.curriculumStore.readState();

	const budgetMinutes = resolveDailyBudget(options.budgetMinutes, state.terms);

	const queueResult: DailyQueueResult = solveDailyQueue({
		nodes,
		chains,
		states,
		courses: state.courses,
		chapters: state.chapters,
		milestones: state.milestones,
		constraints: state.constraints,
		tombstones,
		deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
		budgetMinutes,
		energyLevel: options.energyLevel,
		nowMs,
	});

	const simulation = simulateHorizonFeasibility({
		nodes,
		chains,
		states,
		courses: state.courses,
		chapters: state.chapters,
		milestones: state.milestones,
		constraints: state.constraints,
		tombstones,
		deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
		dailyBudgetMinutes: budgetMinutes,
		horizonDays: options.horizonDays,
		energyLevel: options.energyLevel,
		nowMs,
	});

	const activeCourseIds = new Set(
		state.courses.filter((c) => c.lifecycle === "active").map((c) => c.courseId),
	);
	const syncCutoffMs = nowMs + 14 * 86_400_000;
	const pendingChapters: ExternalSyncPrompt["pendingChapters"] = [];
	for (const ch of state.chapters) {
		if (!activeCourseIds.has(ch.courseId)) continue;
		if (ch.materializationStatus === "skipped") continue;
		const targetMs = Date.parse(ch.targetDate);
		if (Number.isFinite(targetMs) && targetMs > syncCutoffMs) continue;
		if (ch.nodeIds.length === 0) continue;
		const hasUncovered = ch.nodeIds.some((rawId) => {
			const id = resolveTombstoneChain(rawId, tombstones);
			const st = states.get(id);
			return !st || st.grounding === "unseen" || st.grounding === "imported_only";
		});
		if (hasUncovered) {
			pendingChapters.push({
				chapterId: ch.chapterId,
				courseId: ch.courseId,
				title: ch.title,
				targetDate: ch.targetDate,
				nodeCount: ch.nodeIds.length,
			});
		}
	}

	const externalSyncPrompt: ExternalSyncPrompt | null =
		pendingChapters.length > 0
			? {
					pendingChapters,
					message: `${pendingChapters.length} scheduled chapter(s) have uncovered nodes ready for external coverage confirmation.`,
				}
			: null;

	const codeDefenseSummary: CodeDefenseSummary = hookResult?.codeDefenseSummary ?? {
		pendingHotspots: 0,
		recentSnapshots: 0,
		projects: [],
		message: null,
	};

	return {
		items: queueResult.items,
		totalMinutes: queueResult.totalMinutes,
		budgetMinutes: queueResult.budgetMinutes,
		remainingMinutes: queueResult.remainingMinutes,
		energyLevel: queueResult.energyLevel,
		blockedByConstraints: queueResult.blockedByConstraints,
		outerFringeCount: queueResult.outerFringeCount,
		skippedNodeIds: queueResult.skippedNodeIds,
		triageProposal: simulation.triageProposal,
		externalSyncPrompt,
		codeDefenseSummary,
		horizonFeasible: simulation.feasible,
		milestoneForecasts: simulation.milestoneForecasts,
		courseTitles: Object.fromEntries(
			state.courses.flatMap((course) =>
				typeof course.title === "string" && course.title.trim()
					? [[course.courseId, course.title] as const]
					: [],
			),
		),
	};
}

/**
 * Optimistically marks a natural chapter's nodes as `externally_covered` via
 * `EpistemicEvent` (`sourceKind: "external_sync"`) and emits change notifications.
 */
export async function confirmExternalChapter(
	input: ConfirmExternalChapterInput,
	deps: QueueServiceDeps = {},
): Promise<ConfirmExternalChapterResult> {
	if (!input.chapterId || input.chapterId.trim().length === 0) {
		throw new QueueServiceError("chapterId is required", 400, "invalid_chapter_id");
	}
	const action = input.action ?? "confirm";
	const { graphStore, epistemicStore, curriculumStore, writeLock } = resolveDeps(deps);

	const coursesSnap = curriculumStore.readCourses();
	const chapter = coursesSnap.chapters.find((ch) => ch.chapterId === input.chapterId);
	if (!chapter) {
		throw new QueueServiceError(
			`Chapter not found: ${input.chapterId}`,
			404,
			"chapter_not_found",
		);
	}

	const tombstones =
		"readTombstones" in graphStore && typeof graphStore.readTombstones === "function"
			? graphStore.readTombstones()
			: [];

	const nowIso = input.nowIso ?? new Date().toISOString();
	const trimmedNote = input.exceptionNote?.trim() || undefined;

	if (action === "skip") {
		await writeLock(() => {
			const fresh = curriculumStore.readCourses();
			curriculumStore.writeCourses({
				...fresh,
				chapters: fresh.chapters.map((ch) =>
					ch.chapterId === chapter.chapterId
						? { ...ch, materializationStatus: "skipped" }
						: ch,
				),
			});
		});
		emit("curriculum-changed", { courseId: chapter.courseId });
		emit("queue-changed", { courseId: chapter.courseId });
		return {
			ok: true,
			chapterId: chapter.chapterId,
			courseId: chapter.courseId,
			action,
			updatedNodeIds: [],
			appendedEvents: 0,
			...(trimmedNote ? { exceptionNote: trimmedNote } : {}),
		};
	}

	const resolvedNodeIds = [
		...new Set(chapter.nodeIds.map((nid) => resolveTombstoneChain(nid, tombstones))),
	];

	let appendedEvents = 0;
	if (action === "confirm" && resolvedNodeIds.length > 0) {
		const events: EpistemicEvent[] = resolvedNodeIds.map((nodeId) => ({
			eventId: `external_sync:${chapter.chapterId}:${nodeId}:${nowIso}`,
			timestamp: nowIso,
			courseId: chapter.courseId,
			sourceKind: "external_sync",
			nodeId,
			// `slipped` preserves `grounding = "externally_covered"` per replay.ts
			// without falsely promoting to `derived_once`.
			status: "slipped",
			tierEvaluated: 0,
			directAttempt: false,
			hintRung: 0,
			...(trimmedNote ? { misconceptionTag: `external_exception:${trimmedNote}` } : {}),
		}));

		appendedEvents = await writeLock(() => epistemicStore.appendEvents(events));
	}

	emit("epistemic-changed", { nodeIds: resolvedNodeIds });
	emit("queue-changed", { courseId: chapter.courseId });

	return {
		ok: true,
		chapterId: chapter.chapterId,
		courseId: chapter.courseId,
		action,
		updatedNodeIds: resolvedNodeIds,
		appendedEvents,
		...(trimmedNote ? { exceptionNote: trimmedNote } : {}),
	};
}

/**
 * Previews or commits a `SchedulePatch` (either structured or negotiated from
 * natural language via stateless `negotiateSchedulePatch`).
 */
export async function negotiateSchedule(
	input: NegotiateScheduleInput,
	deps: QueueServiceDeps = {},
): Promise<NegotiateScheduleResult> {
	if (input.action !== "preview" && input.action !== "apply") {
		throw new QueueServiceError(
			"action must be 'preview' or 'apply'",
			400,
			"invalid_action",
		);
	}

	const resolved = resolveDeps(deps);
	const nowMs = input.nowMs ?? Date.now();
	const nowIso = new Date(nowMs).toISOString();
	const state = resolved.curriculumStore.readState();
	const budgetMinutes = resolveDailyBudget(input.dailyBudgetMinutes, state.terms);

	let patch: SchedulePatch;
	if (input.patch) {
		patch = parseAndValidateSchedulePatch(JSON.stringify(input.patch), nowIso);
	} else if (input.userRequest && input.userRequest.trim().length > 0) {
		const engine =
			resolved.engine ??
			(resolved.runSubagentFn ? undefined : resolveStrongEngine(resolved.settingsStore));
		patch = await negotiateSchedulePatch({
			userRequest: input.userRequest,
			curriculum: {
				terms: state.terms,
				courses: state.courses,
				chapters: state.chapters,
			},
			milestones: state.milestones,
			currentConstraints: state.constraints,
			engine,
			runSubagentFn: resolved.runSubagentFn,
			nowIso,
		});
	} else {
		throw new QueueServiceError(
			"Either userRequest or patch is required",
			400,
			"missing_patch_or_request",
		);
	}

	const { nodes, chains, crossEdges, tombstones } = readHypergraphData(resolved.graphStore);
	const events = resolved.epistemicStore.readEvents();
	const epistemicStates = replayEpistemicState(events, tombstones, crossEdges, nowMs);

	const preview = previewSchedulePatch(
		{
			nodes,
			chains,
			states: epistemicStates,
			terms: state.terms,
			courses: state.courses,
			chapters: state.chapters,
			milestones: state.milestones,
			constraints: state.constraints,
			tombstones,
			deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
			dailyBudgetMinutes: budgetMinutes,
			horizonDays: input.horizonDays,
			nowMs,
		},
		patch,
	);

	if (input.action === "preview") {
		return {
			action: "preview",
			patch,
			preview,
		};
	}

	const appliedAt = new Date().toISOString();
	const appliedPatch: SchedulePatch = {
		...patch,
		appliedAt,
	};

	const nextState = await resolved.writeLock(() => {
		const currentState = resolved.curriculumStore.readState();
		const currentCoursesSnap = resolved.curriculumStore.readCourses();
		const currentConstraintsSnap = resolved.curriculumStore.readConstraints();
		const updated = applySchedulePatch(currentState, appliedPatch, appliedAt);

		resolved.curriculumStore.writeCourses({
			courses: updated.courses,
			chapters: updated.chapters,
			milestones: currentCoursesSnap.milestones,
			deferredNodeIdsByCourse: updated.deferredNodeIdsByCourse ?? {},
		});
		resolved.curriculumStore.writeConstraints({
			constraints: updated.constraints,
			patches: [...currentConstraintsSnap.patches, appliedPatch],
		});
		return updated;
	});

	emit("curriculum-changed", {});
	emit("queue-changed", {});

	return {
		action: "apply",
		patch: appliedPatch,
		preview,
		curriculum: nextState,
	};
}

function stripJsonCodeFences(raw: string): string {
	const trimmed = raw.trim();
	const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
	return match && match[1] !== undefined ? match[1].trim() : trimmed;
}

function buildLlmReadingSummaryEvaluator(engine: PiEngine): SectionSummaryEvaluateFn {
	return async ({ sectionTitle, learnerSummary, chapterPropositions }) => {
		const propPayload = chapterPropositions.map((p) => ({
			nodeId: p.nodeId ?? p.id,
			name: p.name,
			statement: p.statement,
			regime: p.regime ?? [],
		}));
		const prompt = [
			`Section: ${sectionTitle}`,
			"Target propositions:",
			JSON.stringify(propPayload, null, 2),
			"",
			"Learner summary:",
			learnerSummary,
			"",
			'Return JSON matching {"coveredNodeIds": string[], "omittedPremises": [{"nodeId": string, "missingRegimes": string[], "reason": string}], "uncertainNodes": [{"nodeId": string, "reason": string, "suggestedAction": string}], "regimeViolations": [{"nodeId": string, "regimeTag": string, "reason": string}], "summaryFeedback": string}',
		].join("\n");

		const res = await runSubagent([], {
			engine,
			systemPrompt:
				"You evaluate a learner's reading summary against target propositions and applicability regimes. Respond with raw JSON only.",
			prompt,
			maxTurns: 1,
		});
		const parsed: unknown = JSON.parse(stripJsonCodeFences(res.text));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error("Reading summary evaluator returned invalid JSON object");
		}
		return parsed as SectionSummaryEvaluatorOutput;
	};
}

/**
 * Records a learner's section-end reading summary as `section_summary`
 * epistemic events and broadcasts `"epistemic-changed"` and `"queue-changed"`.
 */
export async function submitSectionReadingSummary(
	input: SubmitSectionReadingSummaryInput,
	deps: QueueServiceDeps = {},
): Promise<SubmitSectionReadingSummaryResult> {
	const trimmedSummary = typeof input.summaryText === "string" ? input.summaryText.trim() : "";
	if (!trimmedSummary) {
		throw new QueueServiceError("summaryText must be non-empty", 400, "empty_summary");
	}

	const resolved = resolveDeps(deps);
	const { graphStore, epistemicStore, curriculumStore, settingsStore, writeLock } = resolved;
	const { nodes: scopedNodes, tombstones } = readHypergraphData(graphStore);

	const rawTargetIds: string[] = [];
	if (Array.isArray(input.nodeIds)) {
		for (const id of input.nodeIds) {
			if (typeof id === "string" && id.trim().length > 0) rawTargetIds.push(id.trim());
		}
	}
	if (typeof input.nodeId === "string" && input.nodeId.trim().length > 0) {
		rawTargetIds.push(input.nodeId.trim());
	}

	let resolvedCourseId = input.courseId?.trim() || undefined;
	let sectionTitle = "Section Reading Summary";
	if (input.chapterId) {
		const ch = curriculumStore
			.readCourses()
			.chapters.find((c) => c.chapterId === input.chapterId);
		if (!ch) {
			throw new QueueServiceError(
				`Chapter not found: ${input.chapterId}`,
				404,
				"chapter_not_found",
			);
		}
		resolvedCourseId ??= ch.courseId;
		sectionTitle = ch.title;
		for (const id of ch.nodeIds) {
			rawTargetIds.push(id);
		}
	}

	const targetNodeIds = [
		...new Set(rawTargetIds.map((id) => resolveTombstoneChain(id, tombstones))),
	];
	if (targetNodeIds.length === 0) {
		throw new QueueServiceError(
			"At least one nodeId, nodeIds, or populated chapterId is required",
			400,
			"missing_target_nodes",
		);
	}

	const recordedAt = input.nowIso ?? new Date().toISOString();
	const confidence =
		typeof input.confidence === "number" && Number.isFinite(input.confidence)
			? Math.min(1, Math.max(0, input.confidence))
			: undefined;

	const nodeById = new Map<string, ScopedGraphNode>();
	for (const node of scopedNodes) {
		const resolvedId = resolveTombstoneChain(node.id, tombstones);
		nodeById.set(node.id, node);
		if (!nodeById.has(resolvedId)) {
			nodeById.set(resolvedId, node);
		}
	}

	const propositions: SectionReadingProposition[] = [];
	for (const nodeId of targetNodeIds) {
		const node = nodeById.get(nodeId);
		if (!node) continue;
		propositions.push({
			id: nodeId,
			nodeId,
			name: node.name,
			statement: node.statement,
			regime: node.regime,
			bearer: node.bearer,
			corePolarity: node.corePolarity,
			courseIds: node.courseIds,
			surfaceTerms: node.surfaceTerms,
			aliases: node.aliases,
		});
	}

	const cleanedKeyPoints = Array.isArray(input.keyPoints)
		? input.keyPoints.map((kp) => kp.trim()).filter(Boolean)
		: [];
	const combinedSummary =
		cleanedKeyPoints.length > 0
			? `${trimmedSummary}\nKey points: ${cleanedKeyPoints.join("; ")}`
			: trimmedSummary;

	let evaluation: SubmitSectionReadingSummaryEvaluation = {
		mode: "deterministic",
		coveredPoints: cleanedKeyPoints,
		missedPoints: [],
		followUpPrompt: null,
	};
	let evalResult: SectionReadingEvaluationResult | null = null;

	if (propositions.length > 0) {
		const evalBase = {
			sectionTitle,
			learnerSummary: combinedSummary,
			chapterPropositions: propositions,
			chapterId: input.chapterId,
			courseId: resolvedCourseId,
			nowIso: recordedAt,
		};

		let evalMode: "llm" | "deterministic" = "deterministic";
		if (!input.skipLlmEvaluation && resolved.evaluateReadingSummaryFn) {
			evalMode = "llm";
			evalResult = await evaluateSectionReadingSummary({
				...evalBase,
				evaluateFn: resolved.evaluateReadingSummaryFn,
			});
		} else if (!input.skipLlmEvaluation && process.env.NODE_ENV !== "test") {
			const strongSpec = resolveSettings(settingsStore.readSettings()).models.strong;
			const engine = resolved.engine ?? (strongSpec ? piEngineForSpec(strongSpec, true) : undefined);
			if (engine) {
				try {
					evalResult = await evaluateSectionReadingSummary({
						...evalBase,
						evaluateFn: buildLlmReadingSummaryEvaluator(engine),
					});
					evalMode = "llm";
				} catch {
					evalResult = null;
					evalMode = "deterministic";
				}
			}
		}

		if (!evalResult) {
			evalResult = await evaluateSectionReadingSummary(evalBase);
			evalMode = "deterministic";
		}

		const propById = new Map<string, SectionReadingProposition>();
		for (const prop of propositions) {
			const id = prop.nodeId ?? prop.id ?? "";
			if (id) propById.set(id, prop);
		}

		const coveredPoints = evalResult.coveredNodeIds.map(
			(id) => propById.get(id)?.name ?? id,
		);
		const missedPoints: string[] = [];
		const missedSeen = new Set<string>();
		for (const omitted of evalResult.omittedPremises) {
			const label =
				omitted.missingRegimes.length > 0
					? `${omitted.name} (missing regime: ${omitted.missingRegimes.join(", ")})`
					: omitted.name;
			if (!missedSeen.has(label)) {
				missedSeen.add(label);
				missedPoints.push(label);
			}
		}
		for (const uncertain of evalResult.uncertainNodes) {
			if (evalResult.omittedPremises.some((o) => o.nodeId === uncertain.nodeId)) continue;
			const label = `${uncertain.name}: ${uncertain.reason}`;
			if (!missedSeen.has(label)) {
				missedSeen.add(label);
				missedPoints.push(label);
			}
		}

		const followUpPrompt =
			evalResult.uncertainNodes[0]?.suggestedAction ??
			evalResult.omittedPremises[0]?.reason ??
			null;

		evaluation = {
			mode: evalMode,
			coveredPoints,
			missedPoints,
			followUpPrompt,
		};
	}

	const suggestedByNodeId = new Map(
		(evalResult?.suggestedEvents ?? []).map((ev) => [ev.nodeId, ev] as const),
	);
	const propIdSet = new Set(propositions.map((p) => p.nodeId ?? p.id ?? "").filter(Boolean));
	const fallbackMissedStatus: EpistemicEvent["status"] =
		evaluation.coveredPoints.length > 0 ? "slipped" : "failed";

	const events: EpistemicEvent[] = targetNodeIds.map((nodeId) => {
		const suggested = suggestedByNodeId.get(nodeId);
		const hasTargetDefinition = propIdSet.has(nodeId);
		const status: EpistemicEvent["status"] = suggested
			? suggested.status
			: !hasTargetDefinition || evaluation.missedPoints.length === 0
				? "demonstrated"
				: fallbackMissedStatus;

		return {
			eventId: `section_summary:${input.chapterId ?? input.chatId ?? "direct"}:${nodeId}:${recordedAt}`,
			timestamp: recordedAt,
			...(resolvedCourseId ?? suggested?.courseId
				? { courseId: resolvedCourseId ?? suggested?.courseId }
				: {}),
			sourceKind: "section_summary",
			nodeId,
			status,
			...(suggested?.errorKind ? { errorKind: suggested.errorKind } : {}),
			tierEvaluated: suggested?.tierEvaluated ?? 1,
			directAttempt: suggested?.directAttempt ?? true,
			hintRung: suggested?.hintRung ?? 0,
			...(suggested?.regimeTag ? { regimeTag: suggested.regimeTag } : {}),
			...(suggested?.misconceptionTag ? { misconceptionTag: suggested.misconceptionTag } : {}),
			...(confidence !== undefined ? { confidence } : {}),
		};
	});

	const recordedEvents = await writeLock(() => epistemicStore.appendEvents(events));
	emit("epistemic-changed", { nodeIds: targetNodeIds });
	emit("queue-changed", { ...(resolvedCourseId ? { courseId: resolvedCourseId } : {}) });

	return {
		ok: true,
		recordedEvents,
		nodeIds: targetNodeIds,
		...(input.chapterId ? { chapterId: input.chapterId } : {}),
		...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
		summaryLength: trimmedSummary.length,
		recordedAt,
		evaluation,
	};
}

/**
 * Returns recent `section_summary` epistemic events for `GET /api/reading/summarize`.
 */
export function getRecentReadingSummaries(
	limit = 20,
	deps: QueueServiceDeps = {},
): EpistemicEvent[] {
	const { epistemicStore } = resolveDeps(deps);
	const maxItems = Math.max(1, Math.min(200, Math.round(limit)));
	return epistemicStore
		.readEvents()
		.filter((ev) => ev.sourceKind === "section_summary")
		.slice(-maxItems)
		.reverse();
}
