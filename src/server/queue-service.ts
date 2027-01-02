/**
 * Queue, Curriculum, External Sync, Schedule Negotiation & Reading Summary Service
 * (Cognitive Harness 2.0, §3.3, §5.1, §8).
 *
 * Orchestrates authoritative ledger reads/writes (`CurriculumStore`, `EpistemicStore`,
 * `HypergraphStore`), `withLedgerWriteLock`, pure `src/core/scheduler` solvers, and
 * delegates reading summaries, schedule negotiation, external chapter coverage,
 * and today-activity accounting to sibling sub-services.
 */

import {
	courseLearningMode,
	DEFAULT_DAILY_BUDGET_MINUTES,
	isChapterLectureCovered,
	isChapterLectureFollowed,
	learningDateIso,
	projectEffectiveEpistemicEvents,
	queueItemActivityRef,
	replayEpistemicState,
	resolveBudgetTerm,
	resolveStoredLectureChoice,
	resolveTermBudget,
	resolveTombstoneChain,
	simulateHorizonFeasibility,
	solveDailyQueue,
	type BudgetAssumption,
	type DailyQueueInput,
	type DailyQueueResult,
	type DayBudgetPlan,
	type EnergyLevel,
	type MilestoneForecast,
	type NextChapter,
	type QueueItem,
	type TodayDiagnosticPrompt,
	type TodayResearchPlan,
	type TriageProposal,
} from "../core/index.ts";
import { emit, subscribe } from "../core/events.ts";
import { groupStudyBlocks } from "../core/study-blocks.ts";
import { ScheduleNegotiationError } from "../agent/schedule-negotiator.ts";
import {
	buildCourseScopedStates,
	readHypergraphData,
} from "./course-scoped-state.ts";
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
	MAX_EXTENSION_MINUTES,
	MIN_EXTENSION_MINUTES,
	readDailyExtension,
	writeDailyExtension,
	type DailyQueueExtension,
	type QueueExtensionPreference,
} from "./daily-extension.ts";
import { buildTodayResearchPlan } from "./dtudy-research-plan.ts";
import { readDismissedExternalCoverageChapterIds } from "./external-coverage-dismissals.ts";
import {
	buildQueueContinuation,
	type QueueContinuation,
} from "./queue-continuation.ts";
import type {
	ExternalSyncPrompt,
	LectureChoice,
} from "./queue-external-coverage.ts";
import {
	loadFollowTimeInput,
	QueueServiceError,
	resolveDeps,
	resolveTodayBudget,
	type CodeDefenseSummary,
	type OnBeforeQueueReadHook,
	type QueueReadHookResult,
	type QueueServiceDeps,
	type ResolvedQueueServiceDeps,
} from "./queue-service-types.ts";
import {
	buildCompletedProbeNodeIdsByCourse,
	buildTeachingGapNodeIdsByCourse,
	buildTodayDiagnosticPrompts,
	buildTodayExclusions,
	buildTodayLessonGaps,
	buildTodayProgress,
	collectTodayActivityChats,
	collectTodayAutoProbeUsage,
	type LessonGap,
	type TodayProgress,
} from "./queue-today-activity.ts";

export { ScheduleNegotiationError };
export { readDailyExtension, clearDailyExtension, writeDailyExtension };
export type { DailyQueueExtension, QueueExtensionPreference };
export { QueueServiceError };
export type {
	CodeDefenseSummary,
	QueueReadHookResult,
	OnBeforeQueueReadHook,
	QueueServiceDeps,
};
export {
	confirmExternalChapter,
	type LectureCoverageMode,
	type LectureChoiceMode,
	type ExternalChapterAction,
	type LectureChoice,
	type ExternalSyncPrompt,
	type ConfirmExternalChapterInput,
	type ConfirmExternalChapterResult,
} from "./queue-external-coverage.ts";
export {
	negotiateSchedule,
	type NegotiateScheduleInput,
	type NegotiateScheduleResult,
} from "./queue-schedule-negotiation.ts";
export {
	submitSectionReadingSummary,
	getRecentReadingSummaries,
	hasReadingSummaryForChat,
	type SubmitSectionReadingSummaryInput,
	type SubmitSectionReadingSummaryEvaluation,
	type SubmitSectionReadingSummaryResult,
} from "./queue-reading-summary.ts";
export type {
	LessonGap,
	TodayRow,
	TodayProgress,
} from "./queue-today-activity.ts";

export interface GetTodayQueueOptions {
	budgetMinutes?: number;
	energyLevel?: EnergyLevel;
	nowMs?: number;
	horizonDays?: number;
	onBeforeQueueRead?: OnBeforeQueueReadHook;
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

export interface SetTodayEnergyInput {
	energyLevel: DailyEnergyChoice;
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
	resolved: ResolvedQueueServiceDeps,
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
	resolved: ResolvedQueueServiceDeps,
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
