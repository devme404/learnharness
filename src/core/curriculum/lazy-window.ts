/**
 * Lazy L1 chapter materialization window & L2 cross-course prerequisite probes
 * (Cognitive Harness 2.0, §3.3).
 *
 * Computes which L0 skeleton `NaturalChapter` entries enter the rolling 10–14 day
 * materialization window (L1), and which upstream cross-course interface nodes
 * need lightweight Prober verification (L2).
 */

import type { CourseScope, Milestone, NaturalChapter } from "../contracts/curriculum.ts";
import type { DerivedNodeState } from "../contracts/epistemic.ts";
import { isCourseSchedulable } from "./model.ts";

export const MIN_LAZY_WINDOW_DAYS = 10;
export const MAX_LAZY_WINDOW_DAYS = 14;
export const DEFAULT_LAZY_WINDOW_DAYS = 14;
export const DEFAULT_MAX_L2_PROBES_PER_PREREQ = 3;

const MS_PER_DAY = 86_400_000;

export interface LazyWindowInput {
	courses: ReadonlyArray<CourseScope>;
	chapters: ReadonlyArray<NaturalChapter>;
	milestones?: ReadonlyArray<Milestone>;
	nodeStates?: ReadonlyMap<string, DerivedNodeState> | Readonly<Record<string, DerivedNodeState>>;
	nowMs?: number;
	/** Rolling horizon in days (typically 10–14; defaults to 14). */
	windowDays?: number;
	/** Max interface probe nodes surfaced per prerequisite course (defaults to 3). */
	maxProbesPerPrereqCourse?: number;
}

export interface PrerequisiteProbeTarget {
	nodeId: string;
	targetCourseId: string;
	sourceCourseId?: string;
	chapterId?: string;
	reason: "unseen" | "externally_covered" | "unverified_regime" | "stale_prerequisite";
	priority: number;
}

export interface LazyWindowPlan {
	windowStartIso: string;
	windowEndIso: string;
	windowDays: number;
	chaptersToMaterialize: NaturalChapter[];
	prerequisiteProbes: PrerequisiteProbeTarget[];
	skippedCourseIds: string[];
}

function getNodeState(
	nodeStates: LazyWindowInput["nodeStates"],
	nodeId: string,
): DerivedNodeState | undefined {
	if (!nodeStates) return undefined;
	if (nodeStates instanceof Map) return nodeStates.get(nodeId);
	return (nodeStates as Readonly<Record<string, DerivedNodeState>>)[nodeId];
}

function assessProbeReason(
	state: DerivedNodeState | undefined,
	windowEndMs: number,
): PrerequisiteProbeTarget["reason"] | null {
	if (!state || state.grounding === "unseen" || state.grounding === "imported_only") {
		return "unseen";
	}
	if (state.grounding === "externally_covered") {
		return "externally_covered";
	}
	if (!state.regimeVerified || state.tier < 2) {
		return "unverified_regime";
	}
	if (state.fsrs.due > 0 && state.fsrs.due <= windowEndMs) {
		return "stale_prerequisite";
	}
	return null;
}

/** Undated chapters sort after dated ones instead of poisoning the comparison. */
function dateMsOrInfinity(value: string | undefined): number {
	if (!value) return Number.POSITIVE_INFINITY;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

function reasonBasePriority(reason: PrerequisiteProbeTarget["reason"]): number {
	switch (reason) {
		case "unseen":
			return 4;
		case "externally_covered":
			return 3;
		case "unverified_regime":
			return 2;
		case "stale_prerequisite":
			return 1;
	}
}

/**
 * Computes the rolling 10–14 day L1 chapter materialization queue and L2
 * cross-course prerequisite interface probes.
 */
export function computeLazyMaterializationWindow(input: LazyWindowInput): LazyWindowPlan {
	const nowMs = input.nowMs ?? Date.now();
	const rawDays = input.windowDays ?? DEFAULT_LAZY_WINDOW_DAYS;
	const windowDays = Math.max(1, Math.round(rawDays));
	const windowEndMs = nowMs + windowDays * MS_PER_DAY;
	const maxPerPrereq = input.maxProbesPerPrereqCourse ?? DEFAULT_MAX_L2_PROBES_PER_PREREQ;

	const courseById = new Map<string, CourseScope>();
	const skippedCourseIds: string[] = [];
	for (const course of input.courses) {
		courseById.set(course.courseId, course);
		if (!isCourseSchedulable(course)) {
			skippedCourseIds.push(course.courseId);
		}
	}
	skippedCourseIds.sort();

	// Chapters referenced by imminent milestones within the window also qualify for L1.
	const milestoneChapterIds = new Set<string>();
	for (const milestone of input.milestones ?? []) {
		const course = courseById.get(milestone.courseId);
		if (!course || !isCourseSchedulable(course)) continue;
		const dueMs = Date.parse(milestone.dueDate);
		if (Number.isFinite(dueMs) && dueMs <= windowEndMs) {
			for (const chId of milestone.chapterIds) {
				milestoneChapterIds.add(chId);
			}
		}
	}

	const chaptersToMaterialize = input.chapters
		.filter((ch) => {
			const course = courseById.get(ch.courseId);
			if (!course || !isCourseSchedulable(course)) return false;
			if (ch.materializationStatus !== "skeleton" && ch.materializationStatus !== "queued") {
				return false;
			}
			if (ch.pinned === true) return true;
			if (milestoneChapterIds.has(ch.chapterId)) return true;
			// Undated chapters have no schedule of their own: only an explicit
			// pin or a milestone pulls them into the L1 window.
			const targetMs = ch.targetDate ? Date.parse(ch.targetDate) : Number.NaN;
			return Number.isFinite(targetMs) && targetMs <= windowEndMs;
		})
		.sort((a, b) => {
			const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
			if (pinDiff !== 0) return pinDiff;
			const dateDiff =
				dateMsOrInfinity(a.targetDate) - dateMsOrInfinity(b.targetDate);
			if (Number.isFinite(dateDiff) && dateDiff !== 0) return dateDiff;
			if (a.order !== b.order) return a.order - b.order;
			return a.chapterId < b.chapterId ? -1 : a.chapterId > b.chapterId ? 1 : 0;
		});

	const probeMap = new Map<string, PrerequisiteProbeTarget>();
	const addProbe = (candidate: PrerequisiteProbeTarget) => {
		const key = `${candidate.targetCourseId}:${candidate.nodeId}`;
		const existing = probeMap.get(key);
		if (!existing || candidate.priority > existing.priority) {
			probeMap.set(key, candidate);
		}
	};

	// 1. Explicit prerequisiteNodeIds declared on chapters entering the L1 window.
	for (const chapter of chaptersToMaterialize) {
		for (const nodeId of chapter.prerequisiteNodeIds ?? []) {
			const state = getNodeState(input.nodeStates, nodeId);
			const reason = assessProbeReason(state, windowEndMs);
			if (!reason) continue;
			addProbe({
				nodeId,
				targetCourseId: chapter.courseId,
				chapterId: chapter.chapterId,
				reason,
				priority: reasonBasePriority(reason) + (chapter.pinned ? 2 : 1),
			});
		}
	}

	// 2. Cross-course interface nodes from prerequisiteCourseIds (capped per prerequisite course).
	const chaptersByCourse = new Map<string, NaturalChapter[]>();
	for (const ch of input.chapters) {
		const list = chaptersByCourse.get(ch.courseId);
		if (list) list.push(ch);
		else chaptersByCourse.set(ch.courseId, [ch]);
	}
	for (const list of chaptersByCourse.values()) {
		list.sort((a, b) => b.order - a.order);
	}

	const milestonesByCourse = new Map<string, Milestone[]>();
	for (const m of input.milestones ?? []) {
		const list = milestonesByCourse.get(m.courseId);
		if (list) list.push(m);
		else milestonesByCourse.set(m.courseId, [m]);
	}

	for (const course of input.courses) {
		if (!isCourseSchedulable(course)) continue;
		for (const prereqCourseId of course.prerequisiteCourseIds) {
			const interfaceCandidates: string[] = [];
			for (const m of milestonesByCourse.get(prereqCourseId) ?? []) {
				for (const nid of m.nodeIds ?? []) {
					if (!interfaceCandidates.includes(nid)) interfaceCandidates.push(nid);
				}
			}
			for (const ch of chaptersByCourse.get(prereqCourseId) ?? []) {
				for (const nid of ch.nodeIds) {
					if (!interfaceCandidates.includes(nid)) interfaceCandidates.push(nid);
				}
			}

			let addedForCourse = 0;
			for (const nodeId of interfaceCandidates) {
				if (addedForCourse >= maxPerPrereq) break;
				const state = getNodeState(input.nodeStates, nodeId);
				const reason = assessProbeReason(state, windowEndMs);
				if (!reason) continue;
				addProbe({
					nodeId,
					targetCourseId: course.courseId,
					sourceCourseId: prereqCourseId,
					reason,
					priority: reasonBasePriority(reason),
				});
				addedForCourse += 1;
			}
		}
	}

	const prerequisiteProbes = [...probeMap.values()].sort((a, b) =>
		b.priority !== a.priority
			? b.priority - a.priority
			: a.targetCourseId !== b.targetCourseId
				? a.targetCourseId < b.targetCourseId
					? -1
					: 1
				: a.nodeId < b.nodeId
					? -1
					: a.nodeId > b.nodeId
						? 1
						: 0,
	);

	return {
		windowStartIso: new Date(nowMs).toISOString(),
		windowEndIso: new Date(windowEndMs).toISOString(),
		windowDays,
		chaptersToMaterialize,
		prerequisiteProbes,
		skippedCourseIds,
	};
}
