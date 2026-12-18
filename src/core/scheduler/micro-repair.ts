/**
 * Shared auto micro-repair budget cap and deadline-risk detection.
 *
 * Automatic repairs are capped as a share of the day's available minutes:
 * 20% normally, 10% when an active deadline is at risk. Voluntary practice and
 * normal learning are never counted against this cap. The helper is exported
 * so future card-minute reservations can feed the same remaining available
 * minutes into queue selection and forecasts.
 */
import type { CourseScope, Milestone } from "../contracts/curriculum.ts";
import { isCourseSchedulable } from "../curriculum/model.ts";

export const MICRO_REPAIR_BASE_CAP_RATIO = 0.2;
export const MICRO_REPAIR_DEADLINE_CAP_RATIO = 0.1;
export const MICRO_REPAIR_DEADLINE_RISK_WINDOW_DAYS = 7;

const MS_PER_DAY = 86_400_000;

export interface MicroRepairCapOptions {
	/** True when an active milestone deadline is imminent/overdue. */
	deadlineRisk?: boolean;
}

/**
 * Maximum minutes of auto-generated micro_repair work that may be scheduled
 * from `availableMinutes`. Floors so the cap is never exceeded. Callers later
 * integrating card minutes should pass the available minutes remaining after
 * the card reservation (or subtract card minutes before calling this helper).
 */
export function microRepairCapMinutes(
	availableMinutes: number,
	options: MicroRepairCapOptions = {},
): number {
	if (!Number.isFinite(availableMinutes) || availableMinutes <= 0) return 0;
	const ratio = options.deadlineRisk
		? MICRO_REPAIR_DEADLINE_CAP_RATIO
		: MICRO_REPAIR_BASE_CAP_RATIO;
	return Math.max(0, Math.floor(availableMinutes * ratio + 1e-9));
}

export interface DeadlineRiskInput {
	milestones: ReadonlyArray<Pick<Milestone, "courseId" | "dueDate">>;
	courses?: ReadonlyArray<Pick<CourseScope, "courseId" | "lifecycle">>;
	nowMs: number;
	windowDays?: number;
}

/**
 * Deadline risk means an active course has a milestone already overdue or due
 * within the next 7 calendar days (Asia/Shanghai learning-day horizon).
 */
export function isDeadlineRisk(input: DeadlineRiskInput): boolean {
	const windowDays = input.windowDays ?? MICRO_REPAIR_DEADLINE_RISK_WINDOW_DAYS;
	const cutoffMs = input.nowMs + Math.max(0, windowDays) * MS_PER_DAY;
	const courseById = new Map<string, Pick<CourseScope, "courseId" | "lifecycle">>();
	for (const course of input.courses ?? []) courseById.set(course.courseId, course);
	for (const milestone of input.milestones) {
		const course = courseById.get(milestone.courseId);
		if (course && !isCourseSchedulable(course)) continue;
		const dueMs = Date.parse(milestone.dueDate);
		if (!Number.isFinite(dueMs)) continue;
		if (dueMs <= cutoffMs) return true;
	}
	return false;
}
