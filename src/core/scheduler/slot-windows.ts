/**
 * Time-slot window parsing, normalization, and conflict resolution for daily scheduling.
 */

import type { ScheduleConstraint } from "../contracts/curriculum.ts";

export interface TimeSlot {
	start: string;
	end: string;
	/** Optional Dtudy course restriction. Omitted means a general slot. */
	courseId?: string;
}

export interface EffectiveSlotWindow {
	start: number;
	end: number;
	/** Omitted means a general window usable by any course. */
	courseId?: string;
}

export interface SlotWindow {
	start: number;
	end: number;
}

export function isConstraintActiveOnDate(constraint: ScheduleConstraint, dateIso: string): boolean {
	if (!constraint.active) return false;
	if (constraint.startDate && dateIso < constraint.startDate.slice(0, 10)) return false;
	if (constraint.endDate && dateIso > constraint.endDate.slice(0, 10)) return false;
	return true;
}

export function parseClockMinutes(value: string): number | null {
	const match = /^(\d{2}):(\d{2})$/.exec(value);
	if (!match) return null;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;
	if (hour === 24 && minute !== 0) return null;
	return hour * 60 + minute;
}

export function formatClockMinutes(total: number): string {
	const clamped = Math.max(0, Math.min(1440, Math.round(total)));
	return `${String(Math.floor(clamped / 60)).padStart(2, "0")}:${String(clamped % 60).padStart(2, "0")}`;
}

export function mergeSlotWindows(windows: ReadonlyArray<SlotWindow>): SlotWindow[] {
	const parsed = windows
		.filter((window) => window.start < window.end)
		.map((window) => ({ ...window }))
		.sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: SlotWindow[] = [];
	for (const window of parsed) {
		const last = merged[merged.length - 1];
		if (last && window.start <= last.end) {
			last.end = Math.max(last.end, window.end);
		} else {
			merged.push(window);
		}
	}
	return merged;
}

export function subtractSlotWindows(
	source: ReadonlyArray<SlotWindow>,
	blocked: ReadonlyArray<SlotWindow>,
): SlotWindow[] {
	const mergedBlocked = mergeSlotWindows(blocked);
	const result: SlotWindow[] = [];
	for (const window of source) {
		let segments: SlotWindow[] = [{ ...window }];
		for (const block of mergedBlocked) {
			const next: SlotWindow[] = [];
			for (const segment of segments) {
				if (block.end <= segment.start || block.start >= segment.end) {
					next.push(segment);
					continue;
				}
				if (block.start > segment.start) {
					next.push({ start: segment.start, end: block.start });
				}
				if (block.end < segment.end) {
					next.push({ start: block.end, end: segment.end });
				}
			}
			segments = next;
		}
		result.push(...segments.filter((segment) => segment.start < segment.end));
	}
	return result;
}

export function readSlotCourseId(slot: TimeSlot): string | null | undefined {
	const raw: unknown = (slot as { courseId?: unknown }).courseId;
	if (raw === undefined) return undefined;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves confirmed slots into disjoint effective windows:
 *  - same-course windows merge by union;
 *  - a course-specific window overrides a general window in its overlap;
 *  - overlaps between different course-specific windows are excluded;
 *  - invalid or unknown course designations reserve their windows as
 *    conflicts, shielding those overlaps from general and other courses.
 *
 * Invalid course designations and unknown course IDs are never downgraded to
 * general windows or silently dropped when they overlap usable slots. Omitted
 * knownCourseIds keeps valid course labels without catalog filtering.
 */
export function resolveEffectiveSlotWindows(
	slots: ReadonlyArray<TimeSlot>,
	knownCourseIds?: ReadonlySet<string>,
): EffectiveSlotWindow[] {
	const general: SlotWindow[] = [];
	const blocked: SlotWindow[] = [];
	const byCourse = new Map<string, SlotWindow[]>();
	for (const slot of slots) {
		const start = parseClockMinutes(slot.start);
		const end = parseClockMinutes(slot.end);
		if (start === null || end === null || start >= end) continue;
		const courseId = readSlotCourseId(slot);
		if (courseId === null) {
			blocked.push({ start, end });
			continue;
		}
		if (courseId !== undefined) {
			if (knownCourseIds && !knownCourseIds.has(courseId)) {
				blocked.push({ start, end });
				continue;
			}
			const list = byCourse.get(courseId) ?? [];
			list.push({ start, end });
			byCourse.set(courseId, list);
		} else {
			general.push({ start, end });
		}
	}
	const mergedGeneral = mergeSlotWindows(general);
	const blockedWindows = mergeSlotWindows(blocked);
	const specificByCourse: Array<[string, SlotWindow[]]> = [...byCourse.entries()].map(
		([courseId, windows]) => [courseId, mergeSlotWindows(windows)],
	);
	const allSpecific = mergeSlotWindows(specificByCourse.flatMap(([, windows]) => windows));
	const effective: EffectiveSlotWindow[] = [];
	for (const window of subtractSlotWindows(
		mergedGeneral,
		mergeSlotWindows([...allSpecific, ...blockedWindows]),
	)) {
		effective.push({ ...window });
	}
	for (const [courseId, windows] of specificByCourse) {
		const others = mergeSlotWindows([
			...specificByCourse
				.filter(([otherCourseId]) => otherCourseId !== courseId)
				.flatMap(([, otherWindows]) => otherWindows),
			...blockedWindows,
		]);
		for (const window of subtractSlotWindows(windows, others)) {
			effective.push({ ...window, courseId });
		}
	}
	return effective.sort(
		(a, b) =>
			a.start - b.start ||
			a.end - b.end ||
			(a.courseId ?? "").localeCompare(b.courseId ?? ""),
	);
}

export function effectiveSlotMinutes(
	slots: ReadonlyArray<TimeSlot>,
	knownCourseIds?: ReadonlySet<string>,
): number {
	return resolveEffectiveSlotWindows(slots, knownCourseIds).reduce(
		(sum, window) => sum + window.end - window.start,
		0,
	);
}
