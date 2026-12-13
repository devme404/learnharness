/**
 * Study-window helpers shared by syllabus import and outline revision.
 *
 * A course may carry an explicit window (start/end), inherit its term window,
 * or be self-paced with no window at all. Chapters keep their own optional
 * target date; the distribution below fills chapter dates from whichever window
 * applies, and nothing else imposes one.
 */

const MS_PER_DAY = 86_400_000;

/** Parses a caller-supplied date string; null when absent or unparseable. */
export function parseDateMs(raw: string | undefined | null): number | null {
	if (!raw || !raw.trim()) return null;
	const ms = Date.parse(raw.trim());
	return Number.isFinite(ms) ? ms : null;
}

/** Formats a timestamp as a UTC `YYYY-MM-DD` calendar day. */
export function formatIsoDate(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Normalizes a parseable date to `YYYY-MM-DD`; null when it cannot be parsed.
 */
export function normalizeDateOnly(raw: string): string | null {
	const ms = parseDateMs(raw);
	return ms === null ? null : formatIsoDate(ms);
}

/**
 * Distributes `count` chapter dates evenly across `[startDate, endDate]`.
 * Without a usable window the chapters stay undated: a self-paced course must
 * not invent deadlines.
 */
export function distributeTargetDates(
	count: number,
	startDate?: string,
	endDate?: string,
): string[] {
	if (count <= 0) return [];
	const startMs = parseDateMs(startDate);
	const endMs = parseDateMs(endDate);
	if (startMs === null || endMs === null || endMs < startMs) {
		return [];
	}
	if (count === 1) return [formatIsoDate(startMs)];
	return Array.from({ length: count }, (_, idx) => {
		const ms = startMs + Math.round(((endMs - startMs) * idx) / (count - 1));
		return formatIsoDate(ms);
	});
}

/**
 * The effective study window for a course: an explicit window wins, otherwise
 * the owning term's range applies. Self-paced courses with neither stay open.
 */
export function resolveCourseWindow(
	explicit: { startDate?: string; endDate?: string },
	term: { startDate: string; endDate: string } | undefined,
): { startDate?: string; endDate?: string } {
	const startMs = parseDateMs(explicit.startDate);
	const endMs = parseDateMs(explicit.endDate);
	if (startMs !== null && endMs !== null) {
		return {
			startDate: formatIsoDate(startMs),
			endDate: formatIsoDate(endMs),
		};
	}
	if (term) {
		const termStart = parseDateMs(term.startDate);
		const termEnd = parseDateMs(term.endDate);
		if (termStart !== null && termEnd !== null) {
			return { startDate: formatIsoDate(termStart), endDate: formatIsoDate(termEnd) };
		}
	}
	return {};
}

/** Falls back to a default window only when the caller supplied no dates at all. */
export function defaultWindow(
	startDate: string | undefined,
	endDate: string | undefined,
	nowMs: number,
	fallbackDays = 90,
): { startDate: string; endDate: string } {
	const startMs = parseDateMs(startDate) ?? nowMs;
	const endMs = parseDateMs(endDate) ?? startMs + fallbackDays * MS_PER_DAY;
	return { startDate: formatIsoDate(startMs), endDate: formatIsoDate(endMs) };
}
