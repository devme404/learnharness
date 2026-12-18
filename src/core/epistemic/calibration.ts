/**
 * Epistemic calibration & hint-reliance analytics (Cognitive Harness 2.0).
 *
 * Aggregates calibration bias (confidence vs empirical accuracy) and hint
 * reliance grouped by `(courseId | memoryPoolId, sourceKind)`.
 */

import type { EpistemicEvent, EpistemicSourceKind } from "../contracts/epistemic.ts";
import type { MemoryPoolId } from "../contracts/hypergraph.ts";
import { isMasteryEvidenceEvent } from "./evidence.ts";

export interface CalibrationBucket {
	scopeId: string;
	scopeKind: "course" | "memory_pool" | "global";
	courseId?: string;
	memoryPoolId?: MemoryPoolId;
	sourceKind: EpistemicSourceKind;
	sampleCount: number;
	demonstratedCount: number;
	accuracyRate: number;
	confidenceSampleCount: number;
	meanConfidence: number | null;
	/** Signed calibration bias = meanConfidence - accuracyRate (overconfident if > 0). */
	calibrationBias: number;
	/** Mean absolute calibration error across confidence-annotated events. */
	calibrationAbsError: number;
	/** Mean normalized hint reliance ∈ [0, 1]. */
	hintReliance: number;
	directAttemptRate: number;
}

export interface CalibrationSummary {
	buckets: CalibrationBucket[];
	overall: {
		sampleCount: number;
		accuracyRate: number;
		meanConfidence: number | null;
		calibrationBias: number;
		calibrationAbsError: number;
		hintReliance: number;
	};
}

export interface CalibrationOptions {
	/** Optional mapping from courseId to MemoryPoolId when grouping by pool. */
	courseToPool?: ReadonlyMap<string, MemoryPoolId> | Readonly<Record<string, MemoryPoolId>>;
	/** Grouping dimension for the scope part of `(scope, sourceKind)`. Default: `"auto"`. */
	groupBy?: "auto" | "course" | "memory_pool";
}

function lookupPool(
	courseId: string | undefined,
	courseToPool: CalibrationOptions["courseToPool"],
): MemoryPoolId | undefined {
	if (!courseId || !courseToPool) return undefined;
	if (courseToPool instanceof Map) return courseToPool.get(courseId);
	return (courseToPool as Readonly<Record<string, MemoryPoolId>>)[courseId];
}

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function resolveScope(
	event: EpistemicEvent,
	options: CalibrationOptions,
): {
	scopeId: string;
	scopeKind: "course" | "memory_pool" | "global";
	courseId?: string;
	memoryPoolId?: MemoryPoolId;
} {
	const pool = event.memoryPoolId ?? lookupPool(event.courseId, options.courseToPool);
	const mode = options.groupBy ?? "auto";

	if (mode === "memory_pool") {
		if (pool) {
			return {
				scopeId: pool,
				scopeKind: "memory_pool",
				memoryPoolId: pool,
			};
		}
		return { scopeId: "global", scopeKind: "global" };
	}

	if (mode === "course") {
		if (event.courseId) {
			return {
				scopeId: event.courseId,
				scopeKind: "course",
				courseId: event.courseId,
				memoryPoolId: pool,
			};
		}
		return { scopeId: "global", scopeKind: "global" };
	}

	// "auto": prefer courseId if present, else memoryPoolId, else global
	if (event.courseId) {
		return {
			scopeId: event.courseId,
			scopeKind: "course",
			courseId: event.courseId,
			memoryPoolId: pool,
		};
	}
	if (pool) {
		return {
			scopeId: pool,
			scopeKind: "memory_pool",
			memoryPoolId: pool,
		};
	}
	return { scopeId: "global", scopeKind: "global" };
}

interface MutableAccumulator {
	scopeId: string;
	scopeKind: "course" | "memory_pool" | "global";
	courseId?: string;
	memoryPoolId?: MemoryPoolId;
	sourceKind: EpistemicSourceKind;
	sampleCount: number;
	demonstratedCount: number;
	confidenceSampleCount: number;
	confidenceSum: number;
	confidenceOutcomeSum: number;
	absErrorSum: number;
	hintRelianceSum: number;
	directAttemptCount: number;
}

/**
 * Computes calibration bias and hint reliance grouped by `(courseId | memoryPoolId, sourceKind)`.
 */
export function computeCalibrationStats(
	events: ReadonlyArray<EpistemicEvent>,
	options: CalibrationOptions = {},
): CalibrationSummary {
	const accumulators = new Map<string, MutableAccumulator>();
	let totalSamples = 0;
	let totalDemonstrated = 0;
	let totalConfSamples = 0;
	let totalConfSum = 0;
	let totalConfOutcomeSum = 0;
	let totalAbsErrorSum = 0;
	let totalHintSum = 0;

	for (const event of events) {
		if (!isMasteryEvidenceEvent(event)) continue;
		const scope = resolveScope(event, options);
		const key = `${scope.scopeKind}:${scope.scopeId}:${event.sourceKind}`;
		let acc = accumulators.get(key);
		if (!acc) {
			acc = {
				scopeId: scope.scopeId,
				scopeKind: scope.scopeKind,
				courseId: scope.courseId,
				memoryPoolId: scope.memoryPoolId,
				sourceKind: event.sourceKind,
				sampleCount: 0,
				demonstratedCount: 0,
				confidenceSampleCount: 0,
				confidenceSum: 0,
				confidenceOutcomeSum: 0,
				absErrorSum: 0,
				hintRelianceSum: 0,
				directAttemptCount: 0,
			};
			accumulators.set(key, acc);
		}

		const outcome = event.status === "demonstrated" ? 1 : 0;
		const hintScore = clamp01(event.hintRung / 5);

		acc.sampleCount += 1;
		acc.demonstratedCount += outcome;
		acc.hintRelianceSum += hintScore;
		if (event.directAttempt) acc.directAttemptCount += 1;

		totalSamples += 1;
		totalDemonstrated += outcome;
		totalHintSum += hintScore;

		if (typeof event.confidence === "number" && Number.isFinite(event.confidence)) {
			const conf = clamp01(event.confidence);
			const absErr = Math.abs(conf - outcome);
			acc.confidenceSampleCount += 1;
			acc.confidenceSum += conf;
			acc.confidenceOutcomeSum += outcome;
			acc.absErrorSum += absErr;

			totalConfSamples += 1;
			totalConfSum += conf;
			totalConfOutcomeSum += outcome;
			totalAbsErrorSum += absErr;
		}
	}

	const buckets: CalibrationBucket[] = [...accumulators.values()]
		.map((acc) => {
			const meanConfidence =
				acc.confidenceSampleCount > 0 ? acc.confidenceSum / acc.confidenceSampleCount : null;
			const confAccuracy =
				acc.confidenceSampleCount > 0
					? acc.confidenceOutcomeSum / acc.confidenceSampleCount
					: 0;
			return {
				scopeId: acc.scopeId,
				scopeKind: acc.scopeKind,
				...(acc.courseId !== undefined ? { courseId: acc.courseId } : {}),
				...(acc.memoryPoolId !== undefined ? { memoryPoolId: acc.memoryPoolId } : {}),
				sourceKind: acc.sourceKind,
				sampleCount: acc.sampleCount,
				demonstratedCount: acc.demonstratedCount,
				accuracyRate: acc.sampleCount > 0 ? acc.demonstratedCount / acc.sampleCount : 0,
				confidenceSampleCount: acc.confidenceSampleCount,
				meanConfidence,
				calibrationBias: meanConfidence !== null ? meanConfidence - confAccuracy : 0,
				calibrationAbsError:
					acc.confidenceSampleCount > 0
						? acc.absErrorSum / acc.confidenceSampleCount
						: 0,
				hintReliance: acc.sampleCount > 0 ? acc.hintRelianceSum / acc.sampleCount : 0,
				directAttemptRate: acc.sampleCount > 0 ? acc.directAttemptCount / acc.sampleCount : 0,
			};
		})
		.sort((a, b) =>
			a.scopeId !== b.scopeId
				? a.scopeId < b.scopeId
					? -1
					: 1
				: a.sourceKind < b.sourceKind
					? -1
					: a.sourceKind > b.sourceKind
						? 1
						: 0,
		);

	const overallMeanConfidence = totalConfSamples > 0 ? totalConfSum / totalConfSamples : null;
	const overallConfAccuracy = totalConfSamples > 0 ? totalConfOutcomeSum / totalConfSamples : 0;

	return {
		buckets,
		overall: {
			sampleCount: totalSamples,
			accuracyRate: totalSamples > 0 ? totalDemonstrated / totalSamples : 0,
			meanConfidence: overallMeanConfidence,
			calibrationBias:
				overallMeanConfidence !== null ? overallMeanConfidence - overallConfAccuracy : 0,
			calibrationAbsError: totalConfSamples > 0 ? totalAbsErrorSum / totalConfSamples : 0,
			hintReliance: totalSamples > 0 ? totalHintSum / totalSamples : 0,
		},
	};
}
