/**
 * Queue, Curriculum, External Sync, Schedule Negotiation & Reading Summary Service
 * (Cognitive Harness 2.0, §3.3, §5.1, §8).
 *
 * Orchestrates authoritative ledger reads/writes (`CurriculumStore`, `EpistemicStore`,
 * `HypergraphStore`), `withLedgerWriteLock`, pure `src/core/scheduler` solvers, and
 * the stateless `negotiateSchedulePatch` agent seam.
 */

import {
	buildDiagnosticEvidenceSummary,
	buildExternalCoverageEvents,
	CHAPTER_SPRINT_ACTIVITY_PREFIX,
	RESEARCH_ACTIVITY_PREFIX,
	courseLearningMode,
	applySchedulePatch,
	DEFAULT_DAILY_BUDGET_MINUTES,
	decodeActivityReference,
	isAutoProbeActivityItemId,
	isChapterLectureCovered,
	isChapterLectureFollowed,
	isIndependentPassEvent,
	isMasteryEvidenceEvent,
	isStateGrounded,
	learningDateIso,
	projectEffectiveEpistemicEvents,
	previewSchedulePatch,
	queueItemActivityRef,
	replayEpistemicState,
	resolveBudgetTerm,
	resolveDayBudget,
	resolveStoredLectureChoice,
	resolveTermBudget,
	resolveTombstoneChain,
	simulateHorizonFeasibility,
	solveDailyQueue,
	type BudgetAssumption,
	type ChatSummary,
	type CrossScopeEdge,
	type CurriculumState,
	type DailyQueueInput,
	type DailyQueueResult,
	type DayBudgetPlan,
	type DayBudgetResolution,
	type EnergyLevel,
	type EpistemicEvent,
	type Milestone,
	type MilestoneForecast,
	type NaturalChapter,
	type NextChapter,
	type QueueItem,
	type ScheduleConstraint,
	type SchedulePatch,
	type SchedulePatchPreview,
	type ScopedGraphNode,
	type Term,
	type TombstoneEntry,
	type TriageProposal,
	type TimeSlot,
	type DerivedNodeState,
	type TodayDiagnosticPrompt,
	type TodayResearchPlan,
} from "../core/index.ts";
import { buildTodayResearchPlan } from "./dtudy-research-plan.ts";
import { emit, subscribe } from "../core/events.ts";
import {
	groupStudyBlocks,
	studyBlockItemIds,
} from "../core/study-blocks.ts";
import type {
	ChatStore,
	CurriculumStore,
	EpistemicStore,
	GraphStore,
	HypergraphStore,
	SettingsStore,
} from "../core/ports.ts";
import type { DiagnosticStore } from "../store/diagnostics.ts";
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
import { readExplicitBudget } from "./daily-budget.ts";
import {
	isDailyEnergyChoice,
	readDailyEnergy,
	writeDailyEnergy,
	type DailyEnergyChoice,
	type DailyEnergyRecord,
} from "./daily-energy.ts";
import {
	clearDailyExtension,
	isQueueExtensionPreference,
	readDailyExtension,
	writeDailyExtension,
	MAX_EXTENSION_MINUTES,
	MIN_EXTENSION_MINUTES,
	type DailyQueueExtension,
	type QueueExtensionPreference,
} from "./daily-extension.ts";
export { readDailyExtension, clearDailyExtension, writeDailyExtension };
export type { DailyQueueExtension, QueueExtensionPreference };
import {
	dismissExternalCoverageChapter,
	readDismissedExternalCoverageChapterIds,
	restoreExternalCoverageChapter,
} from "./external-coverage-dismissals.ts";
import { readPracticeTiming } from "./practice-timing.ts";
import { readPsPlannerInput } from "./personal-system.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";
import { resolveChatScope } from "./session-scope.ts";
import {
	buildCourseScopedStates,
	readHypergraphData,
} from "./course-scoped-state.ts";
import {
	buildQueueContinuation,
	type QueueContinuation,
} from "./queue-continuation.ts";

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
	chatStore?: ChatStore;
	writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
	onBeforeQueueRead?: OnBeforeQueueReadHook;
	engine?: PiEngine;
	runSubagentFn?: RunSubagentFn;
	evaluateReadingSummaryFn?: SectionSummaryEvaluateFn;
	readPracticeTiming?: (
		chatId: string,
	) => ReadonlyArray<{ activeMs: number; submitted: boolean }>;
	diagnosticStore?: DiagnosticStore;
	timeInputLoader?: (nowMs: number) => Promise<{
		status: "ready" | "unavailable";
		followConfirmed: boolean;
		timezone?: string;
		days: Array<{
			date: string;
			slots: Array<{ start: string; end: string; courseId?: string }>;
			hardMaxMinutes?: number;
		}>;
	} | null>;
}

export interface GetTodayQueueOptions {
	budgetMinutes?: number;
	energyLevel?: EnergyLevel;
	nowMs?: number;
	horizonDays?: number;
	onBeforeQueueRead?: OnBeforeQueueReadHook;
}

export type LectureCoverageMode = "follow" | "confirm" | "skip";
export type LectureChoiceMode = LectureCoverageMode;
export type ExternalChapterAction = "confirm" | "follow" | "skip" | "defer";

export interface LectureChoice {
	courseId: string;
	chapterId: string;
	title: string;
	mode: LectureChoiceMode;
}

export interface LessonGap {
	courseId: string;
	nodeId: string;
	chatId: string;
	title: string;
}

export interface ExternalSyncPrompt {
	pendingChapters: Array<{
		chapterId: string;
		courseId: string;
		title: string;
		targetDate?: string;
		nodeCount: number;
	}>;
	message: string;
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

export interface ExtendTodayQueueInput {
	minutes: number;
	courseId?: string;
	preference: QueueExtensionPreference;
}

export interface TodayQueueResponse {
	deadlineRisk?: boolean;
	generalMinutesLeft?: number;
	items: QueueItem[];
	totalMinutes: number;
	/** Effective available budget after slots and authorization ceilings. */
	budgetMinutes: number;
	/** Raw resolved budget before slot or authorization ceilings. */
	rawBudgetMinutes: number;
	remainingMinutes: number;
	energyLevel: number;
	blockedByConstraints: string[];
	outerFringeCount: number;
	skippedNodeIds: string[];
	triageProposal: TriageProposal | null;
	externalSyncPrompt: ExternalSyncPrompt | null;
	/** Editable lecture choices, including today's skipped chapters. */
	lectureChoices?: LectureChoice[];
	codeDefenseSummary: CodeDefenseSummary;
	horizonFeasible: boolean;
	budgetAssumption: BudgetAssumption;
	/** Persisted default on the selected term (null when unset). */
	termDefaultMinutes: number | null;
	/** Selected term identity, when the curriculum has a term. */
	termId: string | null;
	termName: string | null;
	/** Today's explicit override file value (null when none; 0 is real). */
	todayOverrideMinutes: number | null;
	/** Fallback used when neither a term default nor a today override exists. */
	fallbackBudgetMinutes: number;
	timeSource: "ps-follow-slots" | "dtudy-autonomous";
	dayBudgets: DayBudgetPlan[];
	milestoneForecasts: MilestoneForecast[];
	/** Outline-only next chapter per active schedulable course, awaiting materialization. */
	nextChapters?: NextChapter[];
	/** courseId → the user's course title, so surfaces never show a slug. */
	courseTitles: Record<string, string>;
	/** Today's activity progress and learner-authorized extension. */
	progress?: TodayProgress;
	/** Locked, conditional follow-up preview for spare time after today's plan. */
	continuation?: QueueContinuation;
	/** Completed same-day lessons whose failed teach check is still ungrounded. */
	lessonGaps?: LessonGap[];
	/** Active diagnostic batches and due delayed retests ready from Today. */
	diagnosticPrompts?: TodayDiagnosticPrompt[];
	research?: TodayResearchPlan;
}

export interface ConfirmExternalChapterInput {
	chapterId: string;
	action?: ExternalChapterAction;
	exceptionNote?: string;
	nowIso?: string;
}

export interface ConfirmExternalChapterResult {
	ok: true;
	chapterId: string;
	courseId: string;
	action: ExternalChapterAction;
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
		chatStore: deps.chatStore ?? stores.chatStore,
		writeLock: deps.writeLock ?? withLedgerWriteLock,
		onBeforeQueueRead: deps.onBeforeQueueRead,
		engine: deps.engine,
		runSubagentFn: deps.runSubagentFn,
		evaluateReadingSummaryFn: deps.evaluateReadingSummaryFn,
		readPracticeTiming: deps.readPracticeTiming ?? readPracticeTiming,
		diagnosticStore:
			deps.diagnosticStore ??
			(stores as Partial<typeof stores>).diagnosticStore,
		timeInputLoader: deps.timeInputLoader,
	};
}

function buildTodayDiagnosticPrompts(
	activeCourses: ReadonlyArray<{ courseId: string; title?: string }>,
	loaded: {
		chapters: ReadonlyArray<NaturalChapter>;
		nodes: ReadonlyArray<ScopedGraphNode>;
		tombstones: ReadonlyArray<TombstoneEntry>;
		events: ReadonlyArray<EpistemicEvent>;
	},
	resolved: ReturnType<typeof resolveDeps>,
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

function resolveTodayBudget(
	requested: number | undefined,
	terms: ReadonlyArray<Term>,
	constraints: ReadonlyArray<ScheduleConstraint>,
	hardMaxMinutes: number | undefined,
	nowMs: number = Date.now(),
	addedMinutes: number = 0,
): DayBudgetResolution {
	const dateIso = learningDateIso(nowMs);
	const extra =
		typeof addedMinutes === "number" && Number.isFinite(addedMinutes) && addedMinutes > 0
			? Math.round(addedMinutes)
			: 0;
	let manual: number | undefined;
	if (typeof requested === "number" && Number.isFinite(requested) && requested >= 0) {
		manual = Math.round(requested);
	} else {
		// A budget the learner set for today wins over the term default; it
		// expires with the local date and `0` is a real budget. It never copies
		// into future days.
		manual = readExplicitBudget(nowMs);
	}
	let resolved: DayBudgetResolution;
	if (manual !== undefined) {
		resolved = resolveDayBudget({
			dateIso,
			todayIso: dateIso,
			manualTodayMinutes: manual,
			hardMaxMinutes,
			constraints,
		});
	} else {
		const term = resolveTermBudget(terms, dateIso);
		resolved = resolveDayBudget({
			dateIso,
			todayIso: dateIso,
			termBudgetMinutes: term.minutes,
			defaultBudgetMinutes: DEFAULT_DAILY_BUDGET_MINUTES,
			hardMaxMinutes,
			constraints,
		});
	}
	if (extra <= 0) return resolved;
	// A blackout still forbids today's work; an explicit learner extension only
	// relaxes the normal effective capped budget by its exact added minutes for
	// this local date. Confirmed slots and authorization ceilings still apply.
	if (resolved.blockedByConstraints.length > 0) return resolved;
	const hardCeiling =
		typeof hardMaxMinutes === "number" && Number.isFinite(hardMaxMinutes)
			? Math.max(0, Math.min(1440, Math.round(hardMaxMinutes)))
			: undefined;
	const rawMinutes = Math.min(1440, resolved.rawMinutes + extra);
	const minutes = Math.min(
		rawMinutes,
		hardCeiling ?? Number.POSITIVE_INFINITY,
	);
	return {
		...resolved,
		minutes,
		rawMinutes,
	};
}

interface FollowTimeInput {
	active: boolean;
	slotsByDate?: Record<string, TimeSlot[]>;
	hardMaxMinutesByDate?: Record<string, number>;
	todaySlots?: TimeSlot[];
	todayHardMax?: number;
}

async function loadFollowTimeInput(
	resolved: ReturnType<typeof resolveDeps>,
	nowMs: number,
	dateIso: string,
): Promise<FollowTimeInput> {
	let input: Awaited<ReturnType<NonNullable<QueueServiceDeps["timeInputLoader"]>>>;
	try {
		input = resolved.timeInputLoader
			? await resolved.timeInputLoader(nowMs)
			: await readPsPlannerInput(nowMs);
	} catch {
		input = null;
	}
	if (
		!input ||
		input.status !== "ready" ||
		!input.followConfirmed ||
		input.timezone !== "Asia/Shanghai"
	) {
		return { active: false };
	}
	const slotsByDate: Record<string, TimeSlot[]> = {};
	const hardMaxMinutesByDate: Record<string, number> = {};
	for (const day of input.days) {
		const slots: TimeSlot[] = [];
		for (const slot of day.slots) {
			const rawCourseId: unknown = (slot as { courseId?: unknown }).courseId;
			if (rawCourseId !== undefined) {
				if (typeof rawCourseId !== "string" || !rawCourseId.trim()) {
					// Keep following active and reserve the interval as an invalid
					// designation. Dropping it or disabling follow would either open
					// the window to other courses or fall back to unlimited autonomous
					// scheduling.
					slots.push({ start: slot.start, end: slot.end, courseId: "" });
				} else {
					slots.push({
						start: slot.start,
						end: slot.end,
						courseId: rawCourseId.trim(),
					});
				}
			} else {
				slots.push({ start: slot.start, end: slot.end });
			}
		}
		slotsByDate[day.date] = slots;
		if (typeof day.hardMaxMinutes === "number" && Number.isFinite(day.hardMaxMinutes)) {
			hardMaxMinutesByDate[day.date] = Math.max(0, Math.round(day.hardMaxMinutes));
		}
	}
	// Today's execution queue always uses confirmed slots; keep the simulation
	// on the same input even when the loader omitted today from its day list.
	if (!Object.prototype.hasOwnProperty.call(slotsByDate, dateIso)) {
		slotsByDate[dateIso] = [];
	}
	return {
		active: true,
		slotsByDate,
		hardMaxMinutesByDate,
		todaySlots: slotsByDate[dateIso] ?? [],
		todayHardMax: hardMaxMinutesByDate[dateIso],
	};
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

interface TodayAutoProbeUsage {
	completedItemIds: string[];
	activeItemIds: string[];
}

interface TodayActivityChat {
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

function studyBlockMembers(itemId: string): string[] {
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

function collectTodayActivityChats(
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
function collectTodayAutoProbeUsage(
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

function parseActivityEstimateMinutes(itemId: string): number {
	const lower = itemId.toLowerCase();
	for (const [prefix, minutes] of ACTIVITY_ESTIMATE_MINUTES) {
		if (lower.startsWith(prefix)) return minutes;
	}
	return 0;
}

function estimateActivityMinutes(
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

function readSubmittedActivityTimings(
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

function estimateUnmeasuredMemberMinutes(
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

function buildTodayProgress(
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

function resolvedNodeIds(
	ids: ReadonlyArray<string>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): string[] {
	return [...new Set(ids.map((id) => resolveTombstoneChain(id, tombstones)))].filter(
		(id) => id.length > 0,
	);
}

function resolveItemExclusionTargets(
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

function resolveActivityExclusionTargets(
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

function buildTodayExclusions(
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

function buildTeachingGapNodeIdsByCourse(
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

function buildTodayLessonGaps(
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

function resolveProbeChatTargets(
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

function buildCompletedProbeNodeIdsByCourse(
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

interface QueueServiceRuntimeState {
	generation: number;
	subscribed: boolean;
	inflight: Map<string, Promise<TodayQueueResponse>>;
	ids: WeakMap<object, number>;
	nextId: number;
}

const QUEUE_INVALIDATION_EVENTS = new Set<string>([
	"queue-changed",
	"curriculum-changed",
	"epistemic-changed",
	"chats-changed",
	"record-changed",
	"turn-settled",
	"code-defense-changed",
	"sources-changed",
]);

function queueRuntimeState(): QueueServiceRuntimeState {
	const g = globalThis as typeof globalThis & {
		__lhQueueServiceRuntime?: QueueServiceRuntimeState;
	};
	return (g.__lhQueueServiceRuntime ??= {
		generation: 0,
		subscribed: false,
		inflight: new Map(),
		ids: new WeakMap(),
		nextId: 0,
	});
}

function queueIdentity(
	state: QueueServiceRuntimeState,
	value: object | undefined | null,
): string {
	if (!value) return "-";
	let id = state.ids.get(value);
	if (id === undefined) {
		id = ++state.nextId;
		state.ids.set(value, id);
	}
	return String(id);
}

function ensureQueueInvalidationSubscription(
	state: QueueServiceRuntimeState,
): void {
	if (state.subscribed) return;
	state.subscribed = true;
	subscribe((event) => {
		if (QUEUE_INVALIDATION_EVENTS.has(event.type)) {
			state.generation += 1;
		}
	});
}

function queueReadKey(
	state: QueueServiceRuntimeState,
	options: GetTodayQueueOptions,
	resolved: ReturnType<typeof resolveDeps>,
	hook: OnBeforeQueueReadHook | undefined,
): string {
	const scalar = (value: unknown, fallback = "u"): string =>
		value === undefined ? fallback : String(value);
	return [
		`budget=${scalar(options.budgetMinutes)}`,
		`energy=${scalar(options.energyLevel)}`,
		`now=${scalar(options.nowMs, "live")}`,
		`horizon=${scalar(options.horizonDays)}`,
		`hook=${queueIdentity(state, hook)}`,
		`graph=${queueIdentity(state, resolved.graphStore)}`,
		`epistemic=${queueIdentity(state, resolved.epistemicStore)}`,
		`curriculum=${queueIdentity(state, resolved.curriculumStore)}`,
		`settings=${queueIdentity(state, resolved.settingsStore)}`,
		`chat=${queueIdentity(state, resolved.chatStore)}`,
		`writeLock=${queueIdentity(state, resolved.writeLock)}`,
		`engine=${queueIdentity(state, resolved.engine)}`,
		`runSubagent=${queueIdentity(state, resolved.runSubagentFn)}`,
		`summaryEvaluator=${queueIdentity(state, resolved.evaluateReadingSummaryFn)}`,
		`practiceTiming=${queueIdentity(state, resolved.readPracticeTiming)}`,
		`timeInput=${queueIdentity(state, resolved.timeInputLoader)}`,
	].join("|");
}

/**
 * Computes Today Queue, MPC feasibility & Triage proposal, external-chapter sync
 * prompt, and Code Defense summary after invoking any pre-read `inbox/` hook.
 *
 * Concurrent identical reads (same options, dependency instances, and hook)
 * share one in-flight computation. This is an in-flight single-flight only:
 * results are never retained, so time, budget and Personal System inputs are
 * always read fresh. Queue-relevant events invalidate an in-flight result and
 * force one trailing recomputation, so update bursts cannot expose stale data.
 */
export async function getTodayQueue(
	options: GetTodayQueueOptions = {},
	deps: QueueServiceDeps = {},
): Promise<TodayQueueResponse> {
	const resolved = resolveDeps(deps);
	const hook =
		options.onBeforeQueueRead ??
		resolved.onBeforeQueueRead ??
		getRegisteredQueueReadHook();
	const state = queueRuntimeState();
	ensureQueueInvalidationSubscription(state);
	const key = queueReadKey(state, options, resolved, hook);
	const existing = state.inflight.get(key);
	if (existing) return existing;
	let run!: Promise<TodayQueueResponse>;
	run = (async () => {
		try {
			while (true) {
				const generation = state.generation;
				const result = await computeTodayQueue(options, resolved, hook);
				if (state.generation === generation) return result;
			}
		} finally {
			if (state.inflight.get(key) === run) state.inflight.delete(key);
		}
	})();
	state.inflight.set(key, run);
	return run;
}

async function computeTodayQueue(
	options: GetTodayQueueOptions,
	resolved: ReturnType<typeof resolveDeps>,
	hook: OnBeforeQueueReadHook | undefined,
): Promise<TodayQueueResponse> {
	let hookResult: QueueReadHookResult | void = undefined;
	if (hook) {
		hookResult = await hook();
	}

	const nowMs = options.nowMs ?? Date.now();
	const { nodes, chains, crossEdges, tombstones } = readHypergraphData(resolved.graphStore);
	const state = resolved.curriculumStore.readState();
	const events = projectEffectiveEpistemicEvents(
		resolved.epistemicStore.readEvents(),
		state.chapters,
	);
	const states = replayEpistemicState(events, tombstones, crossEdges, nowMs);
	const courseStatesByCourse = buildCourseScopedStates(
		nodes,
		state.chapters,
		state.courses,
		events,
		tombstones,
		crossEdges,
		nowMs,
	);

	const todayDateIso = learningDateIso(nowMs);
	const todayActivityChats = collectTodayActivityChats(
		resolved.chatStore,
		todayDateIso,
	);
	const autoProbeUsage = collectTodayAutoProbeUsage(
		resolved.chatStore,
		todayDateIso,
		todayActivityChats,
	);
	const extension = readDailyExtension(nowMs);
	const progress = buildTodayProgress(
		todayActivityChats,
		todayDateIso,
		extension,
		resolved.readPracticeTiming,
	);
	const { excludedItemIds, excludedNodeIdsByCourse } = buildTodayExclusions(
		todayActivityChats,
		state.chapters,
		tombstones,
		nodes,
	);
	const teachingGapNodeIdsByCourse = buildTeachingGapNodeIdsByCourse(
		events,
		nodes,
		courseStatesByCourse,
		tombstones,
	);
	const completedProbeGapNodeIdsByCourse =
		buildCompletedProbeNodeIdsByCourse(
			todayActivityChats,
			state.chapters,
			tombstones,
			excludedItemIds,
		);
	const extraPlan =
		extension && extension.addedMinutes > 0
			? {
					minutes: extension.addedMinutes,
					preference: extension.preference,
					...(extension.courseId ? { courseId: extension.courseId } : {}),
			  }
			: undefined;
	const selectedTerm = resolveBudgetTerm(state.terms, todayDateIso);
	const termBudget = resolveTermBudget(state.terms, todayDateIso);
	const storedTodayOverride = readExplicitBudget(nowMs);
	const effectiveEnergyLevel: EnergyLevel | undefined =
		options.energyLevel ?? readDailyEnergy(nowMs);
	const followInput = await loadFollowTimeInput(resolved, nowMs, todayDateIso);
	const todayBudget = resolveTodayBudget(
		options.budgetMinutes,
		state.terms,
		state.constraints,
		followInput.active ? followInput.todayHardMax : undefined,
		nowMs,
		extension?.addedMinutes ?? 0,
	);
	const budgetMinutes = todayBudget.minutes;

	const simulation = simulateHorizonFeasibility({
		nodes,
		chains,
		states,
		courseStates: courseStatesByCourse,
		terms: state.terms,
		courses: state.courses,
		chapters: state.chapters,
		milestones: state.milestones,
		constraints: state.constraints,
		tombstones,
		deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
		...(autoProbeUsage.completedItemIds.length > 0
			? { completedProbeItemIds: autoProbeUsage.completedItemIds }
			: {}),
		...(autoProbeUsage.activeItemIds.length > 0
			? { activeProbeItemIds: autoProbeUsage.activeItemIds }
			: {}),
		todayBudget,
		...(followInput.active
			? {
					slotsByDate: followInput.slotsByDate,
					hardMaxMinutesByDate: followInput.hardMaxMinutesByDate,
			  }
			: {}),
		horizonDays: options.horizonDays ?? (followInput.active ? 14 : undefined),
		energyLevel: effectiveEnergyLevel,
		nowMs,
	});

	const queueInput: DailyQueueInput = {
		...(simulation.strictRepairCap ? { deadlineRisk: true } : {}),
		nodes,
		chains,
		states,
		courseStates: courseStatesByCourse,
		courses: state.courses,
		chapters: state.chapters,
		milestones: state.milestones,
		constraints: state.constraints,
		tombstones,
		deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
		...(autoProbeUsage.completedItemIds.length > 0
			? { completedProbeItemIds: autoProbeUsage.completedItemIds }
			: {}),
		...(autoProbeUsage.activeItemIds.length > 0
			? { activeProbeItemIds: autoProbeUsage.activeItemIds }
			: {}),
		...(excludedItemIds.length > 0 ? { excludedItemIds } : {}),
		...(Object.keys(excludedNodeIdsByCourse).length > 0
			? { excludedNodeIdsByCourse }
			: {}),
		...(Object.keys(teachingGapNodeIdsByCourse).length > 0
			? { teachingGapNodeIdsByCourse }
			: {}),
		...(Object.keys(completedProbeGapNodeIdsByCourse).length > 0
			? { completedProbeGapNodeIdsByCourse }
			: {}),
		usedMinutes: progress.usedMinutes,
		...(extraPlan ? { extraPlan } : {}),
		dayBudget: todayBudget,
		budgetMinutes,
		...(followInput.active ? { slots: followInput.todaySlots ?? [] } : {}),
		energyLevel: effectiveEnergyLevel,
		nowMs,
	};
	const queueResult: DailyQueueResult = solveDailyQueue(queueInput);
	const continuation = buildQueueContinuation({
		input: queueInput,
		result: queueResult,
	});
	const lessonGaps = buildTodayLessonGaps(
		todayActivityChats,
		events,
		courseStatesByCourse,
		tombstones,
	);

	const activeCourseIds = new Set(
		state.courses.filter((c) => c.lifecycle === "active").map((c) => c.courseId),
	);
	const syncCutoffMs = nowMs + 14 * 86_400_000;
	const dismissedCoverageChapterIds =
		readDismissedExternalCoverageChapterIds(nowMs);
	const pendingChapters: ExternalSyncPrompt["pendingChapters"] = [];
	for (const ch of state.chapters) {
		if (!activeCourseIds.has(ch.courseId)) continue;
		if (ch.materializationStatus === "skipped") continue;
		if (dismissedCoverageChapterIds.has(ch.chapterId)) continue;
		if (
			isChapterLectureFollowed(ch) ||
			isChapterLectureCovered(ch)
		) {
			continue;
		}
		// An undated chapter is not scheduled, so it is never "ready" for external
		// coverage confirmation; only dated chapters enter the prompt.
		const targetMs = ch.targetDate ? Date.parse(ch.targetDate) : Number.NaN;
		if (!Number.isFinite(targetMs)) continue;
		if (targetMs > syncCutoffMs) continue;
		if (ch.nodeIds.length === 0) continue;
		const courseStates = courseStatesByCourse[ch.courseId];
		const hasUncovered = ch.nodeIds.some((rawId) => {
			const id = resolveTombstoneChain(rawId, tombstones);
			// A missing course-scoped state means this course has never seen
			// the node; never fall back to the global view (another course's
			// mastery must not close this chapter).
			const st = courseStates?.get(id);
			return !st || st.grounding === "unseen" || st.grounding === "imported_only";
		});
		if (hasUncovered) {
			pendingChapters.push({
				chapterId: ch.chapterId,
				courseId: ch.courseId,
				title: ch.title,
				...(ch.targetDate ? { targetDate: ch.targetDate } : {}),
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

	const lectureChoices: LectureChoice[] = [];
	for (const ch of state.chapters) {
		if (!activeCourseIds.has(ch.courseId)) continue;
		if (ch.materializationStatus === "skipped") continue;
		const stored = resolveStoredLectureChoice(ch);
		const mode =
			stored ??
			(dismissedCoverageChapterIds.has(ch.chapterId) ? "skip" : null);
		if (!mode) continue;
		lectureChoices.push({
			courseId: ch.courseId,
			chapterId: ch.chapterId,
			title: ch.title,
			mode,
		});
	}

	const codeDefenseSummary: CodeDefenseSummary = hookResult?.codeDefenseSummary ?? {
		pendingHotspots: 0,
		recentSnapshots: 0,
		projects: [],
		message: null,
	};

	const diagnosticPrompts = buildTodayDiagnosticPrompts(
		state.courses.filter((course) => course.lifecycle === "active"),
		{
			chapters: state.chapters,
			nodes,
			tombstones,
			events,
		},
		resolved,
		nowMs,
	);

	const dateIso = learningDateIso(nowMs);
	const groupedItems = groupStudyBlocks(queueResult.items);
	const items = groupedItems.map((item) => ({
		...item,
		activityRef: queueItemActivityRef(dateIso, item),
	}));
	const totalMinutes = items.reduce(
		(sum, item) => sum + Math.max(0, Math.round(item.estimatedMinutes)),
		0,
	);
	const remainingMinutes = Math.max(
		0,
		queueResult.budgetMinutes - progress.usedMinutes - totalMinutes,
	);
	const research = state.courses.some((course) => course.lifecycle === "active" && courseLearningMode(course) === "evolving")
		? buildTodayResearchPlan({
			state,
			profiles: resolved.curriculumStore.readCourses().researchProfiles ?? [],
			nodes,
			states: courseStatesByCourse,
			tombstones,
			items: queueResult.items,
			continuation,
			forecasts: simulation.milestoneForecasts,
			deadlineRisk: queueResult.deadlineRisk,
			remainingMinutes,
			...(followInput.active ? { generalMinutesLeft: queueResult.generalMinutesLeft } : {}),
			progressRows: [...progress.active, ...progress.completed],
			chats: resolved.chatStore.listChats(),
			date: dateIso,
			nowMs,
		})
		: undefined;
	const researchMinutes = research?.totalMinutes ?? 0;
	return {
		items,
		totalMinutes,
		budgetMinutes: queueResult.budgetMinutes,
		rawBudgetMinutes: queueResult.rawBudgetMinutes,
		remainingMinutes: Math.max(0, remainingMinutes - researchMinutes),
		deadlineRisk: queueResult.deadlineRisk,
		generalMinutesLeft: Math.max(0, queueResult.generalMinutesLeft - researchMinutes),
		energyLevel: queueResult.energyLevel,
		blockedByConstraints: queueResult.blockedByConstraints,
		outerFringeCount: queueResult.outerFringeCount,
		skippedNodeIds: queueResult.skippedNodeIds,
		triageProposal: simulation.triageProposal,
		externalSyncPrompt,
		lectureChoices,
		codeDefenseSummary,
		horizonFeasible: simulation.feasible,
		budgetAssumption: todayBudget.assumption,
		termDefaultMinutes: termBudget.minutes ?? null,
		termId: selectedTerm?.termId ?? null,
		termName: selectedTerm?.name ?? null,
		todayOverrideMinutes: storedTodayOverride ?? null,
		fallbackBudgetMinutes: DEFAULT_DAILY_BUDGET_MINUTES,
		timeSource: followInput.active ? "ps-follow-slots" : "dtudy-autonomous",
		dayBudgets: simulation.dayBudgets,
		milestoneForecasts: simulation.milestoneForecasts,
		nextChapters: queueResult.nextChapters ?? [],
		continuation: researchMinutes > 0
			? { ...continuation, unallocatedMinutes: Math.max(0, continuation.unallocatedMinutes - researchMinutes) }
			: continuation,
		lessonGaps,
		...(diagnosticPrompts.length > 0 ? { diagnosticPrompts } : {}),
		...(research ? { research } : {}),
		progress,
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
 * Explicit learner request to extend today's queue by `minutes` and optionally
 * steer the extra plan. Only today's date-scoped added minutes change; all
 * existing constraints, freezes, slots and time-authorization ceilings remain.
 */
export async function extendTodayQueue(
	input: ExtendTodayQueueInput,
	nowMs: number = Date.now(),
	deps: QueueServiceDeps = {},
): Promise<{ ok: true }> {
	const raw = input as unknown;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new QueueServiceError(
			"Body must be a JSON object",
			400,
			"invalid_extension",
		);
	}
	const record = raw as Record<string, unknown>;
	const minutes = record.minutes;
	if (
		typeof minutes !== "number" ||
		!Number.isInteger(minutes) ||
		minutes < MIN_EXTENSION_MINUTES ||
		minutes > MAX_EXTENSION_MINUTES
	) {
		throw new QueueServiceError(
			`minutes must be an integer between ${MIN_EXTENSION_MINUTES} and ${MAX_EXTENSION_MINUTES}`,
			400,
			"invalid_minutes",
		);
	}
	if (!isQueueExtensionPreference(record.preference)) {
		throw new QueueServiceError(
			"preference must be one of auto, new, repair, exam, mixed",
			400,
			"invalid_preference",
		);
	}
	let courseId: string | undefined;
	if (record.courseId !== undefined) {
		if (
			typeof record.courseId !== "string" ||
			!record.courseId.trim()
		) {
			throw new QueueServiceError(
				"courseId must be a non-empty string when provided",
				400,
				"invalid_course_id",
			);
		}
		courseId = record.courseId.trim();
	}
	const resolved = resolveDeps(deps);
	const preference = record.preference;
	await resolved.writeLock(() => {
		const existing = readDailyExtension(nowMs);
		const addedMinutes = Math.min(
			MAX_EXTENSION_MINUTES,
			(existing?.addedMinutes ?? 0) + minutes,
		);
		writeDailyExtension(
			{
				date: learningDateIso(nowMs),
				addedMinutes,
				preference,
				...(courseId ? { courseId } : {}),
			},
			nowMs,
		);
	});
	emit("queue-changed", {});
	try {
		const { flushLearningSummary } = await import("./learning-summary.ts");
		await flushLearningSummary();
	} catch {
		// Publishing the summary must never fail the explicit learner save.
	}
	return { ok: true };
}

export interface SetTodayEnergyInput {
	energyLevel: DailyEnergyChoice;
}

/**
 * Explicit learner request to set today's energy pacing. Scoped to the
 * current Asia/Shanghai learning day and expires at midnight.
 */
export async function setTodayEnergy(
	input: SetTodayEnergyInput,
	nowMs: number = Date.now(),
	deps: QueueServiceDeps = {},
): Promise<DailyEnergyRecord> {
	const raw = input as unknown;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new QueueServiceError(
			"Body must be a JSON object",
			400,
			"invalid_energy_level",
		);
	}
	const energyLevel = (raw as Record<string, unknown>).energyLevel;
	if (!isDailyEnergyChoice(energyLevel)) {
		throw new QueueServiceError(
			"energyLevel must be one of low, normal, high",
			400,
			"invalid_energy_level",
		);
	}
	const resolved = resolveDeps(deps);
	const record = await resolved.writeLock(() =>
		writeDailyEnergy(energyLevel, nowMs),
	);
	emit("queue-changed", {});
	return record;
}

/**
 * Records a learner's lecture decision for a natural chapter.
 *
 * `confirm` persists the chapter's first coverage moment and appends the
 * missing `external_sync` events for its resolved nodes. `follow` records
 * classroom attendance (`lectureFollowAt`) only: the chapter is still studied
 * normally, with no external grounding and no `external_sync` events. `skip`
 * hides only this chapter's pending prompt for the current Asia/Shanghai
 * learning day and clears an earlier coverage/follow choice; `defer` records
 * nothing while keeping the prompt open. Raw ledger history is never deleted:
 * old `external_sync` events of a reverted chapter are projected out of
 * effective planning instead.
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

	const chapter = curriculumStore
		.readCourses()
		.chapters.find((ch) => ch.chapterId === input.chapterId);
	if (!chapter) {
		throw new QueueServiceError(
			`Chapter not found: ${input.chapterId}`,
			404,
			"chapter_not_found",
		);
	}

	const trimmedNote = input.exceptionNote?.trim() || undefined;
	const parsedNow = input.nowIso ? Date.parse(input.nowIso) : Number.NaN;
	const actionNowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
	const actionNowIso =
		input.nowIso && Number.isFinite(parsedNow)
			? input.nowIso
			: new Date(actionNowMs).toISOString();
	const hasTimestamp = (value: string | undefined): boolean =>
		typeof value === "string" && value.trim().length > 0;
	const readTombstones = () =>
		"readTombstones" in graphStore && typeof graphStore.readTombstones === "function"
			? graphStore.readTombstones()
			: [];

	if (action === "defer") {
		// Defer keeps the prompt open and records nothing: it is not coverage.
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

	if (action === "skip") {
		// Legacy POST action name: suppress only today's prompt, never the chapter.
		// Clearing an earlier choice is an explicit revert; its raw external_sync
		// events stay in history and are ignored by the effective projection.
		let curriculumChanged = false;
		let revertedNodeIds: string[] = [];
		await writeLock(() => {
			dismissExternalCoverageChapter(chapter.chapterId, actionNowMs);
			const fresh = curriculumStore.readCourses();
			const freshChapter = fresh.chapters.find(
				(ch) => ch.chapterId === chapter.chapterId,
			);
			if (!freshChapter) return;
			const hadCovered = hasTimestamp(freshChapter.externallyCoveredAt);
			const hadFollow = hasTimestamp(freshChapter.lectureFollowAt);
			if (!hadCovered && !hadFollow) return;
			const nextChapter: NaturalChapter = { ...freshChapter };
			delete nextChapter.externallyCoveredAt;
			delete nextChapter.lectureFollowAt;
			nextChapter.lectureCoverageRevertedAt =
				freshChapter.lectureCoverageRevertedAt ?? actionNowIso;
			curriculumStore.writeCourses({
				...fresh,
				chapters: fresh.chapters.map((ch) =>
					ch.chapterId === freshChapter.chapterId ? nextChapter : ch,
				),
			});
			curriculumChanged = true;
			revertedNodeIds = [...freshChapter.nodeIds];
		});
		if (curriculumChanged) {
			const tombstones = readTombstones();
			const resolvedNodeIds = [
				...new Set(
					revertedNodeIds.map((nid) => resolveTombstoneChain(nid, tombstones)),
				),
			];
			emit("curriculum-changed", { courseId: chapter.courseId });
			emit("epistemic-changed", { nodeIds: resolvedNodeIds });
		}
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

	if (action === "follow") {
		// Lecture taught, but the chapter is studied normally: record classroom
		// progress only, clear any earlier coverage claim, and never write
		// external mastery events or dismiss/skip the chapter.
		let curriculumChanged = false;
		let hadCoverage = false;
		let followNodeIds: string[] = [];
		await writeLock(() => {
			restoreExternalCoverageChapter(chapter.chapterId, actionNowMs);
			const fresh = curriculumStore.readCourses();
			const freshChapter = fresh.chapters.find(
				(ch) => ch.chapterId === chapter.chapterId,
			);
			if (!freshChapter) {
				throw new QueueServiceError(
					`Chapter not found: ${input.chapterId}`,
					404,
					"chapter_not_found",
				);
			}
			const covered = hasTimestamp(freshChapter.externallyCoveredAt);
			const followed = hasTimestamp(freshChapter.lectureFollowAt);
			const reverted = hasTimestamp(freshChapter.lectureCoverageRevertedAt);
			const followAtIso =
				followed && freshChapter.lectureFollowAt
					? freshChapter.lectureFollowAt
					: actionNowIso;
			if (!followed || covered || reverted) {
				const nextChapter: NaturalChapter = {
					...freshChapter,
					lectureFollowAt: followAtIso,
				};
				delete nextChapter.externallyCoveredAt;
				delete nextChapter.lectureCoverageRevertedAt;
				curriculumStore.writeCourses({
					...fresh,
					chapters: fresh.chapters.map((ch) =>
						ch.chapterId === freshChapter.chapterId ? nextChapter : ch,
					),
				});
				curriculumChanged = true;
				hadCoverage = covered;
				followNodeIds = [...freshChapter.nodeIds];
			}
		});
		if (curriculumChanged) {
			emit("curriculum-changed", { courseId: chapter.courseId });
			if (hadCoverage) {
				const tombstones = readTombstones();
				const resolvedNodeIds = [
					...new Set(
						followNodeIds.map((nid) => resolveTombstoneChain(nid, tombstones)),
					),
				];
				emit("epistemic-changed", { nodeIds: resolvedNodeIds });
			}
		}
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

	const tombstones = readTombstones();
	let coveredAtIso = "";
	const appendedEvents = await writeLock(() => {
		restoreExternalCoverageChapter(chapter.chapterId, actionNowMs);
		const fresh = curriculumStore.readCourses();
		const freshChapter = fresh.chapters.find((ch) => ch.chapterId === chapter.chapterId);
		if (!freshChapter) {
			throw new QueueServiceError(
				`Chapter not found: ${input.chapterId}`,
				404,
				"chapter_not_found",
			);
		}
		const hadFollow = hasTimestamp(freshChapter.lectureFollowAt);
		const hadRevert = hasTimestamp(freshChapter.lectureCoverageRevertedAt);
		// The first confirmation owns the chapter's coverage moment; retries and
		// later materialization reuse it so the event identities stay stable.
		coveredAtIso =
			hasTimestamp(freshChapter.externallyCoveredAt) && !hadFollow
				? freshChapter.externallyCoveredAt!
				: actionNowIso;
		if (
			freshChapter.externallyCoveredAt !== coveredAtIso ||
			hadFollow ||
			hadRevert
		) {
			const nextChapter: NaturalChapter = {
				...freshChapter,
				externallyCoveredAt: coveredAtIso,
			};
			delete nextChapter.lectureFollowAt;
			delete nextChapter.lectureCoverageRevertedAt;
			curriculumStore.writeCourses({
				...fresh,
				chapters: fresh.chapters.map((ch) =>
					ch.chapterId === freshChapter.chapterId ? nextChapter : ch,
				),
			});
		}
		const existingEventIds = new Set(epistemicStore.readEvents().map((event) => event.eventId));
		const events = buildExternalCoverageEvents({
			chapter: freshChapter,
			coveredAtIso,
			existingEventIds,
			tombstones,
			...(trimmedNote ? { note: trimmedNote } : {}),
		});
		if (events.length === 0) return 0;
		return epistemicStore.appendEvents(events);
	});

	const resolvedNodeIds = [
		...new Set(chapter.nodeIds.map((nid) => resolveTombstoneChain(nid, tombstones))),
	];
	emit("curriculum-changed", { courseId: chapter.courseId });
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

function canonicalizeJsonValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			if (record[key] !== undefined) out[key] = canonicalizeJsonValue(record[key]);
		}
		return out;
	}
	return value;
}

function canonicalJson(value: unknown): string {
	return JSON.stringify(canonicalizeJsonValue(value));
}

function canonicalPatchPayload(patch: SchedulePatch): string {
	const operations = patch.operations.map((op) =>
		op.op === "triage_defer_nodes"
			? {
					...op,
					nodeIds: [...new Set(op.nodeIds)].sort(),
				}
			: op,
	);
	return canonicalJson({
		summary: patch.summary,
		reason: patch.reason ?? null,
		operations,
		estimatedDeltaMinutes: patch.estimatedDeltaMinutes ?? null,
		estimatedReadinessDelta: patch.estimatedReadinessDelta ?? null,
	});
}

function canonicalCurriculumState(state: CurriculumState): string {
	return canonicalJson({
		terms: state.terms,
		courses: state.courses,
		chapters: state.chapters,
		milestones: state.milestones,
		constraints: state.constraints,
		deferredNodeIdsByCourse: state.deferredNodeIdsByCourse ?? {},
	});
}

function isTriageOnlyPatch(patch: SchedulePatch): boolean {
	return (
		patch.operations.length > 0 &&
		patch.operations.every((operation) => operation.op === "triage_defer_nodes")
	);
}

function triageDeferralsSatisfiedByState(
	patch: SchedulePatch,
	state: CurriculumState,
): boolean {
	if (!isTriageOnlyPatch(patch)) return false;
	for (const operation of patch.operations) {
		if (operation.op !== "triage_defer_nodes") return false;
		const deferred = new Set(state.deferredNodeIdsByCourse?.[operation.courseId] ?? []);
		if (!operation.nodeIds.every((nodeId) => deferred.has(nodeId))) return false;
	}
	return true;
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
	const todayDateIso = learningDateIso(nowMs);
	const followInput = await loadFollowTimeInput(resolved, nowMs, todayDateIso);
	const todayBudget = resolveTodayBudget(
		input.dailyBudgetMinutes,
		state.terms,
		state.constraints,
		followInput.active ? followInput.todayHardMax : undefined,
		nowMs,
	);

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

	if (input.action === "apply" && patch.operations.length === 0) {
		throw new QueueServiceError(
			"Cannot apply a schedule patch with no operations",
			400,
			"empty_patch",
		);
	}

	const { nodes, chains, crossEdges, tombstones } = readHypergraphData(resolved.graphStore);
	const events = projectEffectiveEpistemicEvents(
		resolved.epistemicStore.readEvents(),
		state.chapters,
	);
	const epistemicStates = replayEpistemicState(events, tombstones, crossEdges, nowMs);
	const courseStatesByCourse = buildCourseScopedStates(
		nodes,
		state.chapters,
		state.courses,
		events,
		tombstones,
		crossEdges,
		nowMs,
	);

	const preview = previewSchedulePatch(
		{
			nodes,
			chains,
			states: epistemicStates,
			courseStates: courseStatesByCourse,
			terms: state.terms,
			courses: state.courses,
			chapters: state.chapters,
			milestones: state.milestones,
			constraints: state.constraints,
			tombstones,
			deferredNodeIdsByCourse: state.deferredNodeIdsByCourse,
			todayBudget,
			...(followInput.active
				? {
						slotsByDate: followInput.slotsByDate,
						hardMaxMinutesByDate: followInput.hardMaxMinutesByDate,
				  }
				: {}),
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
	let appliedPatch: SchedulePatch = {
		...patch,
		appliedAt,
	};
	let newlyApplied = false;
	const requestedPayload = canonicalPatchPayload(patch);

	const nextState = await resolved.writeLock(() => {
		const currentState = resolved.curriculumStore.readState();
		const currentCoursesSnap = resolved.curriculumStore.readCourses();
		const currentConstraintsSnap = resolved.curriculumStore.readConstraints();

		const existingById = currentConstraintsSnap.patches.find(
			(candidate) => candidate.patchId === patch.patchId,
		);
		if (existingById) {
			if (canonicalPatchPayload(existingById) !== requestedPayload) {
				throw new QueueServiceError(
					`Schedule patch ${patch.patchId} was already applied with different content`,
					409,
					"patch_conflict",
				);
			}
			appliedPatch = existingById;
			return currentState;
		}

		// Cross-id content dedup is only for redundant triage deferrals whose
		// effect is already present in current state. Generic schedule edits
		// (budget changes, lifecycle toggles, constraints) must be able to apply
		// again after an intervening reversal even when payloads repeat.
		if (triageDeferralsSatisfiedByState(patch, currentState)) {
			const existingDuplicate = currentConstraintsSnap.patches.find(
				(candidate) =>
					isTriageOnlyPatch(candidate) &&
					canonicalPatchPayload(candidate) === requestedPayload,
			);
			if (existingDuplicate) {
				appliedPatch = existingDuplicate;
				return currentState;
			}
		}

		const updated = applySchedulePatch(currentState, appliedPatch, appliedAt);
		if (canonicalCurriculumState(updated) === canonicalCurriculumState(currentState)) {
			throw new QueueServiceError(
				"Schedule patch has no effect on the current state",
				400,
				"noop_patch",
			);
		}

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
		newlyApplied = true;
		return updated;
	});

	if (newlyApplied) {
		emit("curriculum-changed", {});
		emit("queue-changed", {});
	}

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

function extractFirstJsonObject(raw: string): string {
	const fenced = stripJsonCodeFences(raw);
	const trimmed = fenced.trim();
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
	return trimmed;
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
			"Learner summary (may be written in Chinese while propositions/regimes are in English — judge semantic equivalence across languages):",
			learnerSummary,
			"",
			'Return JSON matching {"coveredNodeIds": string[], "omittedPremises": [{"nodeId": string, "missingRegimes": string[], "reason": string}], "uncertainNodes": [{"nodeId": string, "reason": string, "suggestedAction": string}], "regimeViolations": [{"nodeId": string, "regimeTag": string, "reason": string}], "summaryFeedback": string}',
		].join("\n");

		const res = await runSubagent([], {
			engine,
			systemPrompt:
				"You evaluate a learner's reading summary against target propositions and applicability regimes. The learner summary may be in Chinese while target propositions and regimes are in English: match meaning semantically across languages, never penalize language difference alone. Respond with raw JSON only.",
			prompt,
			maxTurns: 1,
		});
		const parsed: unknown = JSON.parse(extractFirstJsonObject(res.text));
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
	if (
		input.nodeId !== undefined &&
		(typeof input.nodeId !== "string" || input.nodeId.trim().length === 0)
	) {
		throw new QueueServiceError("nodeId must be a non-empty string", 400, "invalid_node_id");
	}
	if (
		input.nodeIds !== undefined &&
		(!Array.isArray(input.nodeIds) ||
			input.nodeIds.some((id) => typeof id !== "string" || id.trim().length === 0))
	) {
		throw new QueueServiceError(
			"nodeIds must be an array of non-empty strings",
			400,
			"invalid_node_ids",
		);
	}
	if (
		input.chapterId !== undefined &&
		(typeof input.chapterId !== "string" || input.chapterId.trim().length === 0)
	) {
		throw new QueueServiceError(
			"chapterId must be a non-empty string",
			400,
			"invalid_chapter_id",
		);
	}
	if (
		input.courseId !== undefined &&
		(typeof input.courseId !== "string" || input.courseId.trim().length === 0)
	) {
		throw new QueueServiceError(
			"courseId must be a non-empty string",
			400,
			"invalid_course_id",
		);
	}

	const resolved = resolveDeps(deps);
	const { graphStore, epistemicStore, curriculumStore, settingsStore, writeLock } = resolved;
	const curriculum = curriculumStore.readCourses();
	const { nodes: scopedNodes, tombstones } = readHypergraphData(graphStore);

	const nodeById = new Map<string, ScopedGraphNode>();
	for (const node of scopedNodes) {
		const id = resolveTombstoneChain(node.id, tombstones);
		if (!nodeById.has(id)) nodeById.set(id, node.id === id ? node : { ...node, id });
	}
	const chapterById = new Map(
		curriculum.chapters.map((chapter) => [chapter.chapterId, chapter] as const),
	);
	const chapterNodeIds = (chapter: (typeof curriculum.chapters)[number]): Set<string> => {
		const out = new Set<string>();
		for (const rawId of chapter.nodeIds) {
			const id = resolveTombstoneChain(rawId, tombstones);
			if (nodeById.has(id)) out.add(id);
		}
		return out;
	};
	const courseHasNode = (courseId: string, nodeId: string): boolean => {
		const node = nodeById.get(nodeId);
		if (node?.courseIds.includes(courseId)) return true;
		return curriculum.chapters.some(
			(chapter) => chapter.courseId === courseId && chapterNodeIds(chapter).has(nodeId),
		);
	};
	const canonicalExistingIds = (rawIds: ReadonlyArray<string>): string[] => {
		const out: string[] = [];
		for (const raw of rawIds) {
			const id = resolveTombstoneChain(raw.trim(), tombstones);
			if (!nodeById.has(id)) {
				throw new QueueServiceError(
					`Unknown graph node: ${raw}`,
					404,
					"unknown_node",
				);
			}
			if (!out.includes(id)) out.push(id);
		}
		return out;
	};

	let chat: ReturnType<typeof stores.chatStore.getChat> | undefined;
	let scope: ReturnType<typeof resolveChatScope> | undefined;
	if (input.chatId) {
		chat = stores.chatStore.getChat(input.chatId);
		if (!chat) {
			// Session ownership is decided before any target/course/chapter
			// parameter is interpreted, so a bad batch cannot mask a stale id.
			throw new QueueServiceError(`Unknown chat: ${input.chatId}`, 404, "chat_not_found");
		}
		scope = resolveChatScope(chat);
		if (scope.status === "restricted" || !scope.graphWritable) {
			throw new QueueServiceError(
				"This session's learning scope is no longer available; reopen it from the current course.",
				409,
				"scope_unavailable",
			);
		}
	}

	const explicitRawIds: string[] = [];
	if (input.nodeIds !== undefined) explicitRawIds.push(...input.nodeIds);
	if (input.nodeId !== undefined) explicitRawIds.push(input.nodeId);
	const explicitTargetIds = canonicalExistingIds(explicitRawIds);

	const requestedChapter = input.chapterId
		? chapterById.get(input.chapterId.trim())
		: undefined;
	if (input.chapterId && !requestedChapter) {
		throw new QueueServiceError(
			`Chapter not found: ${input.chapterId}`,
			404,
			"chapter_not_found",
		);
	}
	const requestedCourseId = input.courseId?.trim() || undefined;
	if (requestedCourseId && !curriculum.courses.some((c) => c.courseId === requestedCourseId)) {
		throw new QueueServiceError(
			`Course not found: ${requestedCourseId}`,
			400,
			"course_not_found",
		);
	}

	if (scope) {
		if (scope.courseId) {
			if (requestedCourseId && requestedCourseId !== scope.courseId) {
				throw new QueueServiceError(
					"The reading-summary course does not match this session's course.",
					400,
					"scope_course_mismatch",
				);
			}
			if (requestedChapter && requestedChapter.courseId !== scope.courseId) {
				throw new QueueServiceError(
					"The reading-summary chapter does not belong to this session's course.",
					400,
					"scope_chapter_mismatch",
				);
			}
			if (scope.chapterId && requestedChapter && requestedChapter.chapterId !== scope.chapterId) {
				throw new QueueServiceError(
					"The reading-summary chapter does not match this session's chapter.",
					400,
					"scope_chapter_mismatch",
				);
			}
		} else if (requestedCourseId || requestedChapter) {
			// A course-less explicit-node session cannot be rebound through a
			// reading-summary parameter.
			throw new QueueServiceError(
				"This session has no course binding for that chapter or course.",
				400,
				"scope_course_mismatch",
			);
		}
	}

	let resolvedCourseId: string | undefined;
	if (scope?.courseId) {
		resolvedCourseId = scope.courseId;
	} else if (requestedChapter) {
		if (requestedCourseId && requestedCourseId !== requestedChapter.courseId) {
			throw new QueueServiceError(
				"The requested course does not own the requested chapter.",
				400,
				"scope_course_mismatch",
			);
		}
		resolvedCourseId = requestedChapter.courseId;
	} else {
		resolvedCourseId = requestedCourseId;
	}

	const allowedByScope = scope
		? new Set(scope.allowedNodeIds ?? [])
		: undefined;
	const targetSet = new Set(explicitTargetIds);
	const chapterSet = requestedChapter ? chapterNodeIds(requestedChapter) : undefined;

	if (scope) {
		for (const id of targetSet) {
			if (!allowedByScope!.has(id)) {
				throw new QueueServiceError(
					`Node ${id} is outside this session's scope.`,
					400,
					"scope_target_mismatch",
				);
			}
		}
	}
	if (chapterSet) {
		for (const id of targetSet) {
			if (!chapterSet.has(id)) {
				throw new QueueServiceError(
					`Node ${id} is outside the requested chapter.`,
					400,
					"scope_target_mismatch",
				);
			}
		}
	}
	if (!scope && resolvedCourseId) {
		for (const id of targetSet) {
			if (!courseHasNode(resolvedCourseId, id)) {
				throw new QueueServiceError(
					`Node ${id} is outside the requested course.`,
					400,
					"scope_target_mismatch",
				);
			}
		}
	}

	let targetNodeIds: string[];
	if (targetSet.size > 0) {
		// Explicit targets are the complete batch. A chapter parameter only
		// validates/narrows them; it never appends the whole chapter.
		targetNodeIds = [...targetSet];
	} else if (scope) {
		// A chapter parameter may select the intersection with the persisted
		// targets. Without either an explicit target or a chapter, the request
		// has no section to evaluate; never fall back to the whole session.
		targetNodeIds =
			requestedChapter && chapterSet
				? scope.targetNodes
						.map((node) => node.id)
						.filter((id) => chapterSet.has(id))
				: [];
	} else if (chapterSet) {
		targetNodeIds = [...chapterSet];
	} else {
		targetNodeIds = [];
	}
	if (targetNodeIds.length === 0) {
		throw new QueueServiceError(
			"At least one valid target node is required",
			400,
			"missing_target_nodes",
		);
	}

	const recordedAt = input.nowIso ?? new Date().toISOString();
	const sectionTitle = requestedChapter?.title ?? "Section Reading Summary";
	const confidence =
		typeof input.confidence === "number" && Number.isFinite(input.confidence)
			? Math.min(1, Math.max(0, input.confidence))
			: undefined;

	// Only approved propositions reach the evaluator. A shared node loses the
	// other courses' metadata; the session/server owns attribution.
	const propositions: SectionReadingProposition[] = targetNodeIds.map((nodeId) => {
		const node = nodeById.get(nodeId)!;
		return {
			id: nodeId,
			nodeId,
			name: node.name,
			statement: node.statement,
			regime: node.regime,
			bearer: node.bearer,
			corePolarity: node.corePolarity,
			courseIds: resolvedCourseId ? [resolvedCourseId] : [],
			surfaceTerms: node.surfaceTerms,
			aliases: node.aliases,
		};
	});

	const cleanedKeyPoints = Array.isArray(input.keyPoints)
		? input.keyPoints.map((kp) => kp.trim()).filter(Boolean)
		: [];
	const combinedSummary =
		cleanedKeyPoints.length > 0
			? `${trimmedSummary}\nKey points: ${cleanedKeyPoints.join("; ")}`
			: trimmedSummary;

	const evalBase = {
		sectionTitle,
		learnerSummary: combinedSummary,
		chapterPropositions: propositions,
		...(requestedChapter ? { chapterId: requestedChapter.chapterId } : {}),
		...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
		nowIso: recordedAt,
	};
	let evalResult: SectionReadingEvaluationResult | null = null;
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
			} catch (err) {
				console.warn(
					"[reading-summary] LLM evaluator failed, falling back to deterministic evaluation:",
					err instanceof Error ? err.message : String(err),
				);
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
	const evaluation: SubmitSectionReadingSummaryEvaluation = {
		mode: evalMode,
		coveredPoints,
		missedPoints,
		followUpPrompt:
			evalResult.uncertainNodes[0]?.suggestedAction ??
			evalResult.omittedPremises[0]?.reason ??
			null,
	};

	// An event is written only when the evaluator produced a per-node basis
	// for an approved target. No definition/result means no mastery evidence.
	const targetIdSet = new Set(targetNodeIds);
	const seenEventNodes = new Set<string>();
	const events: EpistemicEvent[] = [];
	for (const suggested of evalResult.suggestedEvents) {
		const nodeId = resolveTombstoneChain(String(suggested.nodeId ?? ""), tombstones);
		if (!targetIdSet.has(nodeId) || !propById.has(nodeId)) continue;
		if (seenEventNodes.has(nodeId)) continue;
		seenEventNodes.add(nodeId);
		events.push({
			eventId: `section_summary:${input.chatId ?? input.chapterId ?? "direct"}:${nodeId}:${recordedAt}`,
			timestamp: recordedAt,
			...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
			sourceKind: "section_summary",
			nodeId,
			status: suggested.status,
			...(suggested.errorKind ? { errorKind: suggested.errorKind } : {}),
			tierEvaluated: suggested.tierEvaluated ?? 1,
			directAttempt: suggested.directAttempt ?? true,
			hintRung: suggested.hintRung ?? 0,
			...(suggested.regimeTag ? { regimeTag: suggested.regimeTag } : {}),
			...(suggested.misconceptionTag
				? { misconceptionTag: suggested.misconceptionTag }
				: {}),
			...(confidence !== undefined ? { confidence } : {}),
		});
	}

	const initialTargets = scope?.targetNodes.map((node) => node.id).sort() ?? [];
	const initialScope = scope
		? {
				courseId: scope.courseId,
				chapterId: scope.chapterId,
				targets: initialTargets,
			}
		: undefined;

	let recordedEvents = 0;
	let writtenNodeIds: string[] = [];
	if (events.length > 0) {
		recordedEvents = await writeLock(() => {
			const currentData = readHypergraphData(graphStore);
			const currentNodeById = new Map<string, ScopedGraphNode>();
			for (const node of currentData.nodes) {
				const id = resolveTombstoneChain(node.id, currentData.tombstones);
				if (!currentNodeById.has(id)) {
					currentNodeById.set(id, node.id === id ? node : { ...node, id });
				}
			}
			for (const targetId of targetNodeIds) {
				const prop = propById.get(targetId)!;
				const current = currentNodeById.get(targetId);
				if (
					!current ||
					current.name !== prop.name ||
					current.statement !== prop.statement ||
					JSON.stringify(current.regime ?? []) !== JSON.stringify(prop.regime ?? [])
				) {
					throw new QueueServiceError(
						"The reading-summary targets changed while the summary was evaluated.",
						409,
						"scope_changed",
					);
				}
			}

			if (input.chatId) {
				const currentChat = stores.chatStore.getChat(input.chatId);
				if (!currentChat) {
					throw new QueueServiceError(
						"The session changed while the summary was evaluated.",
						409,
						"scope_changed",
					);
				}
				const currentScope = resolveChatScope(currentChat);
				const currentTargets = currentScope.targetNodes.map((node) => node.id).sort();
				if (
					currentScope.status === "restricted" ||
					!currentScope.graphWritable ||
					currentScope.courseId !== initialScope?.courseId ||
					currentScope.chapterId !== initialScope?.chapterId ||
					currentTargets.join("\n") !== initialScope?.targets.join("\n")
				) {
					throw new QueueServiceError(
						"The session scope changed while the summary was evaluated.",
						409,
						"scope_changed",
					);
				}
				const currentAllowed = new Set(currentScope.allowedNodeIds ?? []);
				if (targetNodeIds.some((id) => !currentAllowed.has(id))) {
					throw new QueueServiceError(
						"The reading-summary targets are no longer in this session's scope.",
						409,
						"scope_changed",
					);
				}
			} else {
				const currentCurriculum = curriculumStore.readCourses();
				const currentChapter = requestedChapter
					? currentCurriculum.chapters.find(
							(ch) => ch.chapterId === requestedChapter.chapterId,
						)
					: undefined;
				if (
					(requestedChapter && !currentChapter) ||
					(requestedChapter && currentChapter!.courseId !== requestedChapter.courseId)
				) {
					throw new QueueServiceError(
						"The reading-summary chapter changed while the summary was evaluated.",
						409,
						"scope_changed",
					);
				}
				if (requestedCourseId) {
					if (
						!currentCurriculum.courses.some(
							(c) => c.courseId === requestedCourseId,
						)
					) {
						throw new QueueServiceError(
							"The reading-summary course was removed while the summary was evaluated.",
							409,
							"scope_changed",
						);
					}
					for (const targetId of targetNodeIds) {
						const current = currentNodeById.get(targetId);
						const stillInCourse =
							current?.courseIds.includes(requestedCourseId) ||
							currentCurriculum.chapters.some(
								(chapter) =>
									chapter.courseId === requestedCourseId &&
									chapter.nodeIds.some(
										(rawId) =>
											resolveTombstoneChain(rawId, currentData.tombstones) ===
											targetId,
									),
							);
						if (!stillInCourse) {
							throw new QueueServiceError(
								"The reading-summary target left the requested course while it was evaluated.",
								409,
								"scope_changed",
							);
						}
					}
				}
				if (requestedChapter && currentChapter) {
					const currentChapterSet = new Set(
						currentChapter.nodeIds
							.map((rawId) =>
								resolveTombstoneChain(rawId, currentData.tombstones),
							)
							.filter((id) => currentNodeById.has(id)),
					);
					for (const targetId of targetNodeIds) {
						if (!currentChapterSet.has(targetId)) {
							throw new QueueServiceError(
								"The reading-summary target left the requested chapter while it was evaluated.",
								409,
								"scope_changed",
							);
						}
					}
				}
			}

			const existingEventIds = new Set(
				epistemicStore.readEvents().map((event) => event.eventId),
			);
			const freshEvents = events.filter((event) => !existingEventIds.has(event.eventId));
			const appended = epistemicStore.appendEvents(freshEvents);
			writtenNodeIds = freshEvents.slice(0, appended).map((event) => event.nodeId);
			return appended;
		});
	}

	if (input.chatId && typeof stores.chatStore.saveRecallSummary === "function") {
		try {
			stores.chatStore.saveRecallSummary(input.chatId, {
				summaryText: trimmedSummary,
				...(confidence !== undefined ? { confidence } : {}),
				recordedAt,
				evaluation,
			});
		} catch (err) {
			console.warn(
				`[reading-summary] failed to persist recallSummary on chat ${input.chatId}:`,
				err instanceof Error ? err.message : String(err),
			);
		}
	}

	if (recordedEvents > 0) {
		emit("epistemic-changed", { nodeIds: writtenNodeIds });
		emit("queue-changed", {
			...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
		});
	}

	return {
		ok: true,
		recordedEvents,
		nodeIds: targetNodeIds,
		...(requestedChapter ? { chapterId: requestedChapter.chapterId } : {}),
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

/** Exact per-chat recall-summary check for `GET /api/reading/summarize?chatId=`. */
export function hasReadingSummaryForChat(
	chatId: string,
	deps: QueueServiceDeps = {},
): boolean {
	const trimmed = chatId.trim();
	if (!trimmed) return false;
	const { epistemicStore } = resolveDeps(deps);
	const prefix = `section_summary:${trimmed}:`;
	return epistemicStore
		.readEvents()
		.some((ev) => ev.sourceKind === "section_summary" && ev.eventId.startsWith(prefix));
}
