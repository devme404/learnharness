/**
 * Spaced micro-repair state derived from mastery evidence.
 *
 * A qualifying error opens an auto-repair cycle. The first repair is due on the
 * earliest next business date (Asia/Shanghai), then failed repairs space out at
 * 1, 3 and 7 day intervals. Any independent pass (clean unassisted
 * demonstration) exits the cycle. High-confidence errors are flagged so the
 * scheduler can prioritize them for the delayed retest.
 */
import type { EpistemicEvent, MicroRepairState } from "../contracts/epistemic.ts";
import { nextLearningMidnightMs } from "../learning-date.ts";

const MS_PER_DAY = 86_400_000;

export const HIGH_CONFIDENCE_ERROR_THRESHOLD = 0.7;
export const MICRO_REPAIR_INTERVALS_DAYS = [1, 3, 7] as const;

export function createInitialMicroRepairState(): MicroRepairState {
	return {
		active: false,
		stage: 0,
		dueAtMs: null,
		lastErrorAtMs: null,
		confidence: null,
		highConfidence: false,
	};
}

/** A clean, direct, unassisted demonstration exits an active repair cycle. */
export function isIndependentPassEvent(
	event: Pick<EpistemicEvent, "status" | "errorKind" | "directAttempt" | "hintRung">,
): boolean {
	return (
		event.status === "demonstrated" &&
		event.errorKind !== "regime_bypassed" &&
		event.directAttempt === true &&
		event.hintRung === 0
	);
}

/** Whether an event is a real error that opens or advances a repair cycle. */
export function isMicroRepairErrorEvent(
	event: Pick<EpistemicEvent, "status" | "errorKind" | "misconceptionTag">,
): boolean {
	if (event.status === "failed" || event.status === "bypassed") return true;
	// An execution slip only starts repair when it carries a misconception tag;
	// external coverage syncs are silent slips and never trigger repair.
	return event.status === "slipped" && typeof event.misconceptionTag === "string" && event.misconceptionTag.length > 0;
}

/** Start of the next Asia/Shanghai business date after `eventMs`. */
export function nextBusinessDateStartMs(eventMs: number): number {
	return nextLearningMidnightMs(eventMs);
}

function intervalDueAtMs(eventMs: number, stage: number): number {
	const index = Math.min(Math.max(stage - 1, 0), MICRO_REPAIR_INTERVALS_DAYS.length - 1);
	const intervalDays = MICRO_REPAIR_INTERVALS_DAYS[index]!;
	// `nextLearningMidnightMs` is the start of the next business date (D+1).
	// Additional interval days land at the start of D+intervalDays.
	return nextLearningMidnightMs(eventMs) + (intervalDays - 1) * MS_PER_DAY;
}

function normalizeConfidence(value: number | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value)
		? Math.min(1, Math.max(0, value))
		: null;
}

export function advanceMicroRepairState(
	prev: MicroRepairState | undefined,
	event: Pick<
		EpistemicEvent,
		"status" | "errorKind" | "directAttempt" | "hintRung" | "confidence" | "misconceptionTag"
	>,
	eventMs: number,
): MicroRepairState {
	const current = prev ?? createInitialMicroRepairState();
	if (isIndependentPassEvent(event)) {
		// Keep the last-error timestamp so a cleared cycle is distinguishable
		// from a handcrafted/legacy state that never carried schedule history.
		return {
			...createInitialMicroRepairState(),
			lastErrorAtMs: current.lastErrorAtMs,
		};
	}
	const assistedRetest = current.active && event.status === "demonstrated" && event.hintRung > 0;
	if (!isMicroRepairErrorEvent(event) && !assistedRetest) {
		return current;
	}

	const confidence = normalizeConfidence(event.confidence);
	if (!current.active) {
		return {
			active: true,
			stage: 0,
			dueAtMs: nextBusinessDateStartMs(eventMs),
			lastErrorAtMs: eventMs,
			confidence,
			highConfidence:
				confidence !== null && confidence >= HIGH_CONFIDENCE_ERROR_THRESHOLD,
		};
	}

	// Multiple failed checks in one lesson are one cycle. Only a due
	// retest consumes the next interval.
	const progress = current.dueAtMs === null || eventMs >= current.dueAtMs;
	const nextStage = progress ? Math.min(current.stage + 1, MICRO_REPAIR_INTERVALS_DAYS.length) : current.stage;
	const strongestConfidence =
		confidence === null
			? current.confidence
			: current.confidence === null
				? confidence
				: Math.max(current.confidence, confidence);
	return {
		active: true,
		stage: nextStage,
		dueAtMs: progress ? intervalDueAtMs(eventMs, nextStage) : current.dueAtMs,
		lastErrorAtMs: eventMs,
		confidence: strongestConfidence,
		highConfidence:
			current.highConfidence ||
			(confidence !== null && confidence >= HIGH_CONFIDENCE_ERROR_THRESHOLD),
	};
}

export function mergeMicroRepairStates(
	states: ReadonlyArray<MicroRepairState | undefined>,
): MicroRepairState {
	const active = states.filter((state): state is MicroRepairState => state?.active === true);
	if (active.length === 0) return createInitialMicroRepairState();
	let earliestDue: number | null = null;
	let latestError: number | null = null;
	let strongestConfidence: number | null = null;
	let maxStage = 0;
	let highConfidence = false;
	for (const state of active) {
		if (state.dueAtMs !== null && (earliestDue === null || state.dueAtMs < earliestDue)) {
			earliestDue = state.dueAtMs;
		}
		if (
			state.lastErrorAtMs !== null &&
			(latestError === null || state.lastErrorAtMs > latestError)
		) {
			latestError = state.lastErrorAtMs;
		}
		if (
			state.confidence !== null &&
			(strongestConfidence === null || state.confidence > strongestConfidence)
		) {
			strongestConfidence = state.confidence;
		}
		maxStage = Math.max(maxStage, state.stage);
		highConfidence = highConfidence || state.highConfidence;
	}
	return {
		active: true,
		stage: maxStage,
		dueAtMs: earliestDue,
		lastErrorAtMs: latestError,
		confidence: strongestConfidence,
		highConfidence,
	};
}
