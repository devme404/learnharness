/**
 * Shared leaf types, error class, and dependency/budget/engine helpers for
 * the queue service modules. Pure cycle-breaking layer: holds no global caches
 * or runtime subscriptions (those stay single-instance in `queue-service.ts`).
 */

import {
	DEFAULT_DAILY_BUDGET_MINUTES,
	learningDateIso,
	resolveDayBudget,
	resolveTermBudget,
	type DayBudgetResolution,
	type ScheduleConstraint,
	type Term,
	type TimeSlot,
} from "../core/index.ts";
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
import type { SectionSummaryEvaluateFn } from "../agent/consolidation/reading-summary.ts";
import type { RunSubagentFn } from "../agent/schedule-negotiator.ts";
import { readExplicitBudget } from "./daily-budget.ts";
import { readPsPlannerInput } from "./personal-system.ts";
import { readPracticeTiming } from "./practice-timing.ts";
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

export function resolveDeps(deps: QueueServiceDeps = {}) {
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

export type ResolvedQueueServiceDeps = ReturnType<typeof resolveDeps>;

export function resolveTodayBudget(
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

export interface FollowTimeInput {
	active: boolean;
	slotsByDate?: Record<string, TimeSlot[]>;
	hardMaxMinutesByDate?: Record<string, number>;
	todaySlots?: TimeSlot[];
	todayHardMax?: number;
}

export async function loadFollowTimeInput(
	resolved: ResolvedQueueServiceDeps,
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

export function resolveStrongEngine(settingsStore: SettingsStore): PiEngine {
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
