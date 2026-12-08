/**
 * FSRS-6 spaced repetition scheduler (Cognitive Harness 2.0, §3.2).
 *
 * Selectively adapted from ts-fsrs 5.2.3 (FSRS-6), MIT, Open Spaced Repetition.
 * See plugins/flashcards/FSRS-LICENSE.txt. No Date prototype extensions or runtime dependencies.
 *
 * Phase 1-2 uses the unified default 21-parameter weight vector W[0..20].
 */

import type { FsrsCardState } from "../contracts/epistemic.ts";

/** 1=Again, 2=Hard, 3=Good, 4=Easy */
export type FsrsRating = 1 | 2 | 3 | 4;

export interface FsrsSettings {
	/** Target retention in (0, 1]. Defaults to 0.9. */
	retention?: number;
	/** Intra-day learning steps in minutes. Defaults to [1, 10]. */
	learningSteps?: ReadonlyArray<number>;
	/** Intra-day relearning steps in minutes. Defaults to [10]. */
	relearningSteps?: ReadonlyArray<number>;
	/** Study day rollover hour in [0, 23]. Defaults to 4. */
	dayStart?: number;
	/** Optional 21-parameter FSRS-6 weights; defaults to FSRS_DEFAULT_WEIGHTS. */
	weights?: ReadonlyArray<number>;
}

/** Unified Phase 1-2 default FSRS-6 weights W[0..20]. */
export const FSRS_DEFAULT_WEIGHTS: readonly number[] = Object.freeze([
	0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194,
	0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629,
	1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
]);

export const FSRS_MS_PER_MINUTE = 60_000;
export const FSRS_MS_PER_DAY = 86_400_000;

function round8(value: number): number {
	return +value.toFixed(8);
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

export const FSRS_DECAY = -FSRS_DEFAULT_WEIGHTS[20]!;
export const FSRS_FACTOR = round8(Math.exp(Math.pow(FSRS_DECAY, -1) * Math.log(0.9)) - 1);

export function fsrsConstantsForWeights(weights: ReadonlyArray<number> = FSRS_DEFAULT_WEIGHTS): {
	w: ReadonlyArray<number>;
	decay: number;
	factor: number;
} {
	if (weights.length < 21) {
		throw new RangeError("FSRS-6 requires 21 weights W[0..20]");
	}
	const decay = -weights[20]!;
	const factor = round8(Math.exp(Math.pow(decay, -1) * Math.log(0.9)) - 1);
	return { w: weights, decay, factor };
}

function assertTimestamp(nowMs: number): number {
	if (!Number.isFinite(nowMs) || !Number.isFinite(new Date(nowMs).getTime())) {
		throw new RangeError("Expected a finite epoch-millisecond timestamp");
	}
	return nowMs;
}

function dayBounds(nowMs: number, startHour = 4): { start: number; end: number } {
	assertTimestamp(nowMs);
	if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
		throw new RangeError("dayStart must be an integer from 0 to 23");
	}
	const start = new Date(nowMs);
	start.setHours(startHour, 0, 0, 0);
	if (+start > nowMs) {
		start.setDate(start.getDate() - 1);
		start.setHours(startHour, 0, 0, 0);
	}
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	end.setHours(startHour, 0, 0, 0);
	return { start: +start, end: +end };
}

function ordinalDay(nowMs: number, startHour: number): number {
	const date = new Date(dayBounds(nowMs, startHour).start);
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / FSRS_MS_PER_DAY;
}

function reviewDueMs(nowMs: number, days: number, dayStart: number): number {
	const date = new Date(dayBounds(nowMs, dayStart).start);
	date.setDate(date.getDate() + days);
	date.setHours(dayStart, 0, 0, 0);
	return +date;
}

export interface ResolvedFsrsOptions {
	retention: number;
	learningSteps: ReadonlyArray<number>;
	relearningSteps: ReadonlyArray<number>;
	dayStart: number;
	w: ReadonlyArray<number>;
	decay: number;
	factor: number;
	modifier: number;
}

export function resolveFsrsSettings(settings: FsrsSettings = {}): ResolvedFsrsOptions {
	const retention = settings.retention ?? 0.9;
	if (!Number.isFinite(retention) || retention <= 0 || retention > 1) {
		throw new RangeError("retention must be in (0, 1]");
	}
	const learningSteps = settings.learningSteps ?? [1, 10];
	const relearningSteps = settings.relearningSteps ?? [10];
	for (const steps of [learningSteps, relearningSteps]) {
		if (!Array.isArray(steps) || steps.some((step) => !Number.isFinite(step) || step <= 0)) {
			throw new RangeError("Learning steps must be arrays of positive minutes");
		}
	}
	const dayStart = settings.dayStart ?? 4;
	dayBounds(0, dayStart);
	const { w, decay, factor } = fsrsConstantsForWeights(settings.weights ?? FSRS_DEFAULT_WEIGHTS);
	const modifier = round8((Math.pow(retention, 1 / decay) - 1) / factor);
	return {
		retention,
		learningSteps,
		relearningSteps,
		dayStart,
		w,
		decay,
		factor,
		modifier,
	};
}

export function createInitialFsrsCardState(nowMs: number = 0): FsrsCardState {
	assertTimestamp(nowMs);
	return {
		due: nowMs,
		stability: 0,
		difficulty: 0,
		lastAnchorMs: null,
		implicitStreak: 0,
		reps: 0,
		lapses: 0,
		state: 0,
	};
}

/** Computes FSRS-6 retrievability R(t, S) in [0, 1]. */
export function computeRetrievability(
	stabilityDays: number,
	elapsedDays: number,
	weights: ReadonlyArray<number> = FSRS_DEFAULT_WEIGHTS,
): number {
	if (stabilityDays <= 0) return 0;
	const elapsed = Math.max(0, elapsedDays);
	const { decay, factor } = fsrsConstantsForWeights(weights);
	return round8(Math.pow(1 + (factor * elapsed) / stabilityDays, decay));
}

/** Inverts FSRS-6 retrievability to solve virtual elapsed days Δt >= 0 for target r in (0, 1]. */
export function solveElapsedDaysForRetrievability(
	stabilityDays: number,
	retrievability: number,
	weights: ReadonlyArray<number> = FSRS_DEFAULT_WEIGHTS,
): number {
	if (stabilityDays <= 0) return 0;
	const r = clamp(retrievability, 1e-6, 1);
	if (r >= 1) return 0;
	const { decay, factor } = fsrsConstantsForWeights(weights);
	return Math.max(0, (stabilityDays / factor) * (Math.pow(r, 1 / decay) - 1));
}

export function initFsrsDifficulty(
	rating: FsrsRating,
	weights: ReadonlyArray<number> = FSRS_DEFAULT_WEIGHTS,
): number {
	return round8(weights[4]! - Math.exp((rating - 1) * weights[5]!) + 1);
}

export function nextFsrsDifficulty(
	difficulty: number,
	rating: FsrsRating,
	weights: ReadonlyArray<number> = FSRS_DEFAULT_WEIGHTS,
): number {
	const delta = round8((-weights[6]! * (rating - 3) * (10 - difficulty)) / 9);
	return clamp(
		round8(weights[7]! * initFsrsDifficulty(4, weights) + (1 - weights[7]!) * (difficulty + delta)),
		1,
		10,
	);
}

export function shortFsrsStability(
	stability: number,
	rating: FsrsRating,
	weights: ReadonlyArray<number> = FSRS_DEFAULT_WEIGHTS,
): number {
	const safeS = Math.max(0.001, stability);
	const increase = Math.pow(safeS, -weights[19]!) * Math.exp(weights[17]! * (rating - 3 + weights[18]!));
	return round8(clamp(safeS * (rating >= 3 ? Math.max(increase, 1) : increase), 0.001, 36500));
}

export function computeReviewStability(
	cardState: Pick<FsrsCardState, "stability" | "difficulty" | "state">,
	rating: FsrsRating,
	elapsedDays: number,
	weights: ReadonlyArray<number> = FSRS_DEFAULT_WEIGHTS,
): number {
	if (cardState.state === 0 || cardState.stability <= 0) {
		return Math.max(weights[rating - 1]!, 0.1);
	}
	const d = clamp(cardState.difficulty > 0 ? cardState.difficulty : initFsrsDifficulty(3, weights), 1, 10);
	const s = Math.max(0.001, cardState.stability);
	const r = computeRetrievability(s, elapsedDays, weights);
	if (rating === 1) {
		const forgotten = round8(
			clamp(
				weights[11]! * Math.pow(d, -weights[12]!) * (Math.pow(s + 1, weights[13]!) - 1) * Math.exp((1 - r) * weights[14]!),
				0.001,
				36500,
			),
		);
		return clamp(round8(s / Math.exp(weights[17]! * weights[18]!)), 0.001, forgotten);
	}
	const hard = rating === 2 ? weights[15]! : 1;
	const easy = rating === 4 ? weights[16]! : 1;
	return round8(
		clamp(
			s * (1 + Math.exp(weights[8]!) * (11 - d) * Math.pow(s, -weights[9]!) * (Math.exp((1 - r) * weights[10]!) - 1) * hard * easy),
			0.001,
			36500,
		),
	);
}

export function computeScheduledIntervalDays(
	stability: number,
	options: Pick<ResolvedFsrsOptions, "modifier">,
): number {
	return clamp(Math.round(stability * options.modifier), 1, 36500);
}

function learningStepMinutes(
	state: 0 | 1 | 2 | 3,
	rating: FsrsRating,
	options: ResolvedFsrsOptions,
): number {
	const steps = state === 2 || state === 3 ? options.relearningSteps : options.learningSteps;
	let step = 0;
	if (state === 1 && rating >= 3) step += 1;
	if (steps.length === 0 || step >= steps.length) return 0;
	if (state === 2) return steps[step]!;
	if (rating === 1) return steps[0]!;
	if (rating === 2) {
		return Math.round(steps.length === 1 ? steps[0]! * 1.5 : (steps[0]! + steps[1]!) / 2);
	}
	if (rating === 3 && steps[step + 1] !== undefined) {
		return Math.round(steps[step + 1]!);
	}
	return 0;
}

/**
 * Applies an explicit spaced-repetition review (`rating` in 1..4) to `cardState`
 * using the FSRS-6 formulas and resets `implicitStreak` to 0.
 */
export function applyExplicitReview(
	cardState: FsrsCardState,
	rating: FsrsRating,
	settings: FsrsSettings = {},
	nowMs: number = Date.now(),
): FsrsCardState {
	assertTimestamp(nowMs);
	if (!Number.isInteger(rating) || rating < 1 || rating > 4) {
		throw new RangeError("rating must be 1–4");
	}
	if (!cardState || !Number.isInteger(cardState.state) || cardState.state < 0 || cardState.state > 3) {
		throw new RangeError("Invalid schedule state");
	}

	const options = resolveFsrsSettings(settings);
	const elapsed =
		cardState.state === 0 || cardState.lastAnchorMs == null
			? 0
			: Math.max(0, ordinalDay(nowMs, options.dayStart) - ordinalDay(cardState.lastAnchorMs, options.dayStart));

	let stability: number;
	let difficulty: number;
	if (cardState.state === 0) {
		stability = Math.max(options.w[rating - 1]!, 0.1);
		difficulty = clamp(initFsrsDifficulty(rating, options.w), 1, 10);
	} else {
		const baseD = cardState.difficulty > 0 ? cardState.difficulty : initFsrsDifficulty(3, options.w);
		difficulty = nextFsrsDifficulty(baseD, rating, options.w);
		stability =
			cardState.state === 2
				? computeReviewStability(cardState, rating, elapsed, options.w)
				: shortFsrsStability(cardState.stability, rating, options.w);
	}

	const reps = cardState.reps + 1;
	let lapses = cardState.lapses;
	let nextState: 0 | 1 | 2 | 3 = cardState.state;
	let due: number;

	if (cardState.state !== 2 || rating === 1) {
		if (cardState.state === 2) lapses += 1;
		const minutes = learningStepMinutes(cardState.state, rating, options);
		if (minutes > 0) {
			nextState = minutes < 1440 ? (cardState.state === 2 ? 3 : cardState.state || 1) : 2;
			due = nowMs + Math.round(minutes) * FSRS_MS_PER_MINUTE;
		} else {
			nextState = 2;
			const days = computeScheduledIntervalDays(stability, options);
			due = reviewDueMs(nowMs, days, options.dayStart);
		}
	} else {
		const hard = Math.min(
			computeScheduledIntervalDays(computeReviewStability(cardState, 2, elapsed, options.w), options),
			computeScheduledIntervalDays(computeReviewStability(cardState, 3, elapsed, options.w), options),
		);
		const good = Math.max(
			computeScheduledIntervalDays(computeReviewStability(cardState, 3, elapsed, options.w), options),
			hard + 1,
		);
		const easy = Math.max(
			computeScheduledIntervalDays(computeReviewStability(cardState, 4, elapsed, options.w), options),
			good + 1,
		);
		const days = rating === 2 ? hard : rating === 3 ? good : easy;
		nextState = 2;
		due = reviewDueMs(nowMs, days, options.dayStart);
	}

	return {
		due,
		stability,
		difficulty,
		lastAnchorMs: nowMs,
		implicitStreak: 0,
		reps,
		lapses,
		state: nextState,
	};
}
