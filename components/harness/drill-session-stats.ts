export interface DrillAttemptRecord {
	drillId: string;
	correct: boolean;
	latencyMs: number;
}

export interface DrillSubmissionFeedback {
	ok: true;
	drillId: string;
	graded: boolean;
	ungraded: boolean;
	correct: boolean | null;
	expectedAnswer: string;
	latencyMs: number;
	rationale?: string;
	matchedConcepts?: string[];
	missedConcepts?: string[];
	conditionsSatisfied?: string[];
	conditionsMissed?: string[];
	retry?: boolean;
	reason?: string;
}

export interface DrillSessionStats {
	answered: number;
	correctCount: number;
	streak: number;
	accuracyPct: number | null;
	medianLatencyMs: number | null;
}

/** Pure session-statistics calculator for timed Q6 micro-drill attempts. */
export function computeDrillSessionStats(
	attempts: ReadonlyArray<DrillAttemptRecord>,
): DrillSessionStats {
	const answered = attempts.length;
	if (answered === 0) {
		return {
			answered: 0,
			correctCount: 0,
			streak: 0,
			accuracyPct: null,
			medianLatencyMs: null,
		};
	}

	let correctCount = 0;
	for (const item of attempts) {
		if (item.correct) correctCount += 1;
	}

	let streak = 0;
	for (let i = attempts.length - 1; i >= 0; i--) {
		if (attempts[i]!.correct) streak += 1;
		else break;
	}

	const sortedLatencies = attempts
		.map((item) => Math.max(0, Math.round(item.latencyMs)))
		.sort((a, b) => a - b);
	const mid = Math.floor(sortedLatencies.length / 2);
	const medianLatencyMs =
		sortedLatencies.length % 2 === 1
			? sortedLatencies[mid]!
			: Math.round((sortedLatencies[mid - 1]! + sortedLatencies[mid]!) / 2);

	return {
		answered,
		correctCount,
		streak,
		accuracyPct: Math.round((correctCount / answered) * 100),
		medianLatencyMs,
	};
}
