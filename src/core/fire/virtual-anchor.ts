/**
 * FIRe virtual-anchor re-projection (Cognitive Harness 2.0, §3.2).
 *
 * Propagates implicit retrieval credit from a high-order conclusion back to
 * `demonstrated` prerequisite ancestors via continuous FSRS-6 interpolation and
 * virtual time-anchor inversion:
 *
 *   w = min(0.70, alpha_mode * gamma^d * fluencyFactor * 0.65^implicitStreak)
 *   S' = S + w * (S_full - S)                 (D frozen)
 *   r' = (1 - w) * r + w
 *   dt_virtual = (S' / FACTOR) * (r'^(1/DECAY) - 1)
 *   t_last*' = nowMs - dt_virtual
 *   due' = t_last*' + I_target(S')
 */

import type { FsrsCardState } from "../contracts/epistemic.ts";
import {
	FSRS_DEFAULT_WEIGHTS,
	FSRS_MS_PER_DAY,
	computeRetrievability,
	computeReviewStability,
	initFsrsDifficulty,
	resolveFsrsSettings,
	solveElapsedDaysForRetrievability,
} from "./fsrs.ts";

export const DEFAULT_FIRE_GAMMA = 0.7;
export const DEFAULT_FIRE_MAX_WEIGHT = 0.7;
export const FIRE_STREAK_DECAY = 0.65;

export interface FireCreditOptions {
	/** Proof-distance attenuation base gamma in (0, 1]. Defaults to 0.70. */
	gamma?: number;
	/** Maximum allowed credit weight w. Defaults to 0.70 per §3.2. */
	maxWeight?: number;
	/** Target FSRS retention in (0, 1]. Defaults to 0.90. */
	retention?: number;
	/** Optional 21-parameter FSRS-6 weight vector. */
	weights?: ReadonlyArray<number>;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

/**
 * Computes the damped FIRe credit weight `w` for an ancestor at `proofDistance`
 * given `modeAlpha`, `fluencyFactor`, and `implicitStreak`.
 */
export function computeFireCreditWeight(
	proofDistance: number,
	modeAlpha: number,
	fluencyFactor: number,
	implicitStreak: number,
	options: Pick<FireCreditOptions, "gamma" | "maxWeight"> = {},
): number {
	const gamma = clamp(options.gamma ?? DEFAULT_FIRE_GAMMA, 0, 1);
	const maxWeight = clamp(options.maxWeight ?? DEFAULT_FIRE_MAX_WEIGHT, 0, 1);
	const d = Math.max(0, proofDistance);
	const alpha = Math.max(0, modeAlpha);
	const fluency = clamp(fluencyFactor, 0, 1);
	const streak = Math.max(0, implicitStreak);
	const raw = alpha * Math.pow(gamma, d) * fluency * Math.pow(FIRE_STREAK_DECAY, streak);
	return clamp(raw, 0, maxWeight);
}

/**
 * Applies an explicit FIRe credit weight `w in [0, 1]` using virtual time-anchor
 * re-projection. Boundary laws:
 *  - `w = 0`: strict identity (returns an exact copy of `state`)
 *  - `w = 1`: degenerates to a full FSRS-6 `Good` review (`r' = 1`, `t_last*' = nowMs`,
 *             `S' = S_full`, `due' = nowMs + I_target(S_full)`) with `D` frozen.
 */
export function applyFireCreditWithWeight(
	state: FsrsCardState,
	weight: number,
	nowMs: number = Date.now(),
	options: Pick<FireCreditOptions, "retention" | "weights"> = {},
): FsrsCardState {
	if (!Number.isFinite(nowMs)) {
		throw new RangeError("Expected a finite epoch-millisecond timestamp");
	}
	const w = clamp(Number.isFinite(weight) ? weight : 0, 0, 1);
	if (w === 0) {
		return { ...state };
	}

	const weights = options.weights ?? FSRS_DEFAULT_WEIGHTS;
	const resolved = resolveFsrsSettings({
		retention: options.retention,
		learningSteps: [],
		relearningSteps: [],
		weights,
	});

	const isUnseen = state.state === 0 || state.stability <= 0 || state.lastAnchorMs === null;
	const elapsedDays =
		!isUnseen && state.lastAnchorMs !== null
			? Math.max(0, (nowMs - state.lastAnchorMs) / FSRS_MS_PER_DAY)
			: 0;

	const currentStability = isUnseen ? 0 : state.stability;
	const currentRetrievability = isUnseen
		? 0
		: computeRetrievability(currentStability, elapsedDays, weights);

	// Standard Good (rating = 3) stability at current elapsed time.
	const goodStability = isUnseen
		? Math.max(weights[2]!, 0.1)
		: computeReviewStability(
				{
					stability: currentStability,
					difficulty:
						state.difficulty > 0 ? state.difficulty : initFsrsDifficulty(3, weights),
					state: state.state === 1 || state.state === 3 ? 2 : state.state,
				},
				3,
				elapsedDays,
				weights,
			);

	const nextStability = currentStability + w * (goodStability - currentStability);
	const nextRetrievability = (1 - w) * currentRetrievability + w;

	const deltaTVirtualDays = solveElapsedDaysForRetrievability(
		nextStability,
		nextRetrievability,
		weights,
	);
	const nextAnchorMs = Math.round(nowMs - deltaTVirtualDays * FSRS_MS_PER_DAY);
	const targetIntervalDays = nextStability * resolved.modifier;
	const nextDue = Math.round(nextAnchorMs + targetIntervalDays * FSRS_MS_PER_DAY);

	return {
		due: nextDue,
		stability: nextStability,
		// Freeze difficulty D on implicit FIRe credit.
		difficulty: state.difficulty,
		lastAnchorMs: nextAnchorMs,
		implicitStreak: state.implicitStreak + 1,
		reps: Math.max(1, state.reps + 1),
		lapses: state.lapses,
		state: state.state === 0 ? 2 : state.state,
	};
}

/**
 * Applies FIRe virtual time-anchor credit to a prerequisite ancestor state.
 */
export function applyFireCredit(
	state: FsrsCardState,
	proofDistance: number,
	modeAlpha: number,
	fluencyFactor: number,
	nowMs: number = Date.now(),
	options: FireCreditOptions = {},
): FsrsCardState {
	const w = computeFireCreditWeight(
		proofDistance,
		modeAlpha,
		fluencyFactor,
		state.implicitStreak,
		options,
	);
	return applyFireCreditWithWeight(state, w, nowMs, options);
}
