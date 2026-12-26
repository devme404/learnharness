/**
 * Pure curriculum write actions.
 *
 * Every browser mutation of the L0 skeleton is one named action applied to a
 * freshly read `CurriculumState` inside the ledger write lock. Nothing here
 * touches the filesystem: `src/server/curriculum-service.ts` reads, applies,
 * validates and writes, so the same reducer is trivially testable.
 *
 * Product rules encoded here:
 *  - Personal progress is `completedAt` only. The current-chapter pointer is a
 *    course-level field that must name an uncompleted chapter of that course.
 *  - Chapters without a target date are never overdue and never auto-scheduled.
 *  - Retiring outline entries removes active references (milestones,
 *    prerequisites, pointer) but keeps the graph, events and session history.
 */

import type {
	CourseLifecycle,
	CourseScope,
	Milestone,
	NaturalChapter,
	Term,
} from "../contracts/curriculum.ts";
import {
	DEFAULT_COURSE_MEMORY_POOL_ID,
	DEFAULT_COURSE_TARGET_RETENTION_BAND,
	type CurriculumState,
} from "./model.ts";
import {
	distributeTargetDates,
	formatIsoDate,
	normalizeDateOnly,
	parseDateMs,
	resolveCourseWindow,
} from "./schedule-window.ts";

export class CurriculumActionError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(message: string, status = 400, code = "bad_request") {
		super(message);
		this.name = "CurriculumActionError";
		this.status = status;
		this.code = code;
	}
}

const COURSE_LIFECYCLES: ReadonlySet<string> = new Set([
	"planned",
	"active",
	"paused",
	"archived",
]);

export interface OutlineRevisionChapterInput {
	title: string;
	groupTitle?: string;
	keyPoints: string[];
	/** Explicitly keep this existing chapter in place. */
	retainChapterId?: string;
}

export type CurriculumAction =
	| { action: "createTerm"; name: string; startDate: string; endDate: string }
	| {
			action: "createCourse";
			title: string;
			courseId?: string;
			termId?: string | null;
			goal?: string | null;
			canvasCourseId?: string | null;
			materialDirectory?: string | null;
	  }
	| {
			action: "updateCourse";
			courseId: string;
			title?: string;
			goal?: string | null;
			termId?: string | null;
			canvasCourseId?: string | null;
			materialDirectory?: string | null;
			lifecycle?: CourseLifecycle;
	  }
	| {
			action: "addChapter";
			courseId: string;
			title: string;
			groupTitle?: string | null;
			keyPoints?: string[] | null;
			targetDate?: string | null;
	  }
	| {
			action: "editChapter";
			courseId: string;
			chapterId: string;
			title?: string;
			groupTitle?: string | null;
			keyPoints?: string[] | null;
			targetDate?: string | null;
	  }
	| {
			action: "reorderChapters";
			courseId: string;
			chapterIds: string[];
			movedChapterId?: string;
			groupTitle?: string | null;
	  }
	| {
			action: "setCurrentChapter";
			courseId: string;
			chapterId: string | null;
			/** Optional stale guard: only write when the live pointer matches this value. */
			expectedCurrentChapterId?: string | null;
	  }
	| { action: "completeChapter"; courseId: string; chapterId: string; completed: boolean }
	| { action: "completeAndAdvance"; courseId: string; chapterId: string }
	| { action: "deleteChapter"; courseId: string; chapterId: string }
	| {
			action: "reviseOutline";
			courseId: string;
			mode: "append" | "replace";
			baseline: string;
			chapters: OutlineRevisionChapterInput[];
	  };

export interface CurriculumActionContext {
	/** UTC ISO timestamp for this write. */
	nowIso: string;
	/** Random suffix generator for new ids (hex, no prefix). */
	nextId: () => string;
}

export type CurriculumActionFile = "terms" | "courses";

export interface CurriculumActionResult<S = unknown> {
	state: CurriculumState;
	files: CurriculumActionFile[];
	/** Action-specific payload echoed to the caller. */
	value: S;
}

// ─── Input parsing ──────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldLabel(prefix: string, key: string): string {
	return prefix ? `${prefix}.${key}` : key;
}

function requireString(
	value: unknown,
	key: string,
	prefix = "",
	{ allowEmpty = false }: { allowEmpty?: boolean } = {},
): string {
	if (typeof value !== "string") {
		throw new CurriculumActionError(`${fieldLabel(prefix, key)} must be a string`);
	}
	const trimmed = value.trim();
	if (!trimmed && !allowEmpty) {
		throw new CurriculumActionError(`${fieldLabel(prefix, key)} must be a non-empty string`);
	}
	return trimmed;
}

function optionalString(
	value: unknown,
	key: string,
	prefix = "",
): string | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") {
		throw new CurriculumActionError(`${fieldLabel(prefix, key)} must be a string or null`);
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function optionalStringArray(
	value: unknown,
	key: string,
	prefix = "",
): string[] | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (!Array.isArray(value)) {
		throw new CurriculumActionError(`${fieldLabel(prefix, key)} must be an array of strings`);
	}
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") {
			throw new CurriculumActionError(`${fieldLabel(prefix, key)} must contain only strings`);
		}
		const trimmed = item.trim();
		if (trimmed && !out.includes(trimmed)) out.push(trimmed);
	}
	return out;
}

function optionalDate(value: unknown, key: string, prefix = ""): string | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") {
		throw new CurriculumActionError(`${fieldLabel(prefix, key)} must be a string or null`);
	}
	const trimmed = value.trim();
	if (!trimmed) return null;
	const normalized = normalizeDateOnly(trimmed);
	if (normalized === null) {
		throw new CurriculumActionError(`${fieldLabel(prefix, key)} must be a parseable date`);
	}
	return normalized;
}

function requireDate(value: unknown, key: string, prefix = ""): string {
	const normalized = optionalDate(value, key, prefix);
	if (typeof normalized !== "string") {
		throw new CurriculumActionError(`${fieldLabel(prefix, key)} must be a parseable date`);
	}
	return normalized;
}

function requireActionName(body: Record<string, unknown>): string {
	return requireString(body.action, "action");
}

export function parseCurriculumAction(input: unknown): CurriculumAction {
	if (!isRecord(input)) {
		throw new CurriculumActionError("Body must be a JSON object");
	}
	switch (requireActionName(input)) {
		case "createTerm":
			return {
				action: "createTerm",
				name: requireString(input.name, "name"),
				startDate: requireDate(input.startDate, "startDate"),
				endDate: requireDate(input.endDate, "endDate"),
			};
		case "createCourse":
			return {
				action: "createCourse",
				title: requireString(input.title, "title"),
				courseId: optionalString(input.courseId, "courseId") ?? undefined,
				termId: optionalString(input.termId, "termId"),
				goal: optionalString(input.goal, "goal"),
				canvasCourseId: optionalString(input.canvasCourseId, "canvasCourseId"),
				materialDirectory: optionalString(input.materialDirectory, "materialDirectory"),
			};
		case "updateCourse": {
			const lifecycle = input.lifecycle === undefined ? undefined : requireString(input.lifecycle, "lifecycle");
			if (lifecycle !== undefined && !COURSE_LIFECYCLES.has(lifecycle)) {
				throw new CurriculumActionError(
					"lifecycle must be one of planned, active, paused, archived",
				);
			}
			const title = input.title === undefined ? undefined : requireString(input.title, "title");
			return {
				action: "updateCourse",
				courseId: requireString(input.courseId, "courseId"),
				...(title !== undefined ? { title } : {}),
				goal: optionalString(input.goal, "goal"),
				termId: optionalString(input.termId, "termId"),
				canvasCourseId: optionalString(input.canvasCourseId, "canvasCourseId"),
				materialDirectory: optionalString(input.materialDirectory, "materialDirectory"),
				...(lifecycle !== undefined ? { lifecycle: lifecycle as CourseLifecycle } : {}),
			};
		}
		case "addChapter":
			return {
				action: "addChapter",
				courseId: requireString(input.courseId, "courseId"),
				title: requireString(input.title, "title"),
				groupTitle: optionalString(input.groupTitle, "groupTitle"),
				keyPoints: optionalStringArray(input.keyPoints, "keyPoints"),
				targetDate: optionalDate(input.targetDate, "targetDate"),
			};
		case "editChapter": {
			const title = input.title === undefined ? undefined : requireString(input.title, "title");
			return {
				action: "editChapter",
				courseId: requireString(input.courseId, "courseId"),
				chapterId: requireString(input.chapterId, "chapterId"),
				...(title !== undefined ? { title } : {}),
				groupTitle: optionalString(input.groupTitle, "groupTitle"),
				keyPoints: optionalStringArray(input.keyPoints, "keyPoints"),
				targetDate: optionalDate(input.targetDate, "targetDate"),
			};
		}
		case "reorderChapters": {
			if (!Array.isArray(input.chapterIds) || input.chapterIds.length === 0) {
				throw new CurriculumActionError("chapterIds must be a non-empty array");
			}
			const chapterIds = input.chapterIds.map((id, idx) =>
				requireString(id, `chapterIds[${idx}]`),
			);
			const movedChapterId = optionalString(input.movedChapterId, "movedChapterId") ?? undefined;
			return {
				action: "reorderChapters",
				courseId: requireString(input.courseId, "courseId"),
				chapterIds,
				...(movedChapterId ? { movedChapterId } : {}),
				groupTitle: optionalString(input.groupTitle, "groupTitle"),
			};
		}
		case "setCurrentChapter": {
			const expectedCurrentChapterId = optionalString(
				input.expectedCurrentChapterId,
				"expectedCurrentChapterId",
			);
			return {
				action: "setCurrentChapter",
				courseId: requireString(input.courseId, "courseId"),
				chapterId:
					input.chapterId === null ? null : requireString(input.chapterId, "chapterId"),
				...(expectedCurrentChapterId !== undefined ? { expectedCurrentChapterId } : {}),
			};
		}
		case "completeChapter": {
			if (typeof input.completed !== "boolean") {
				throw new CurriculumActionError("completed must be a boolean");
			}
			return {
				action: "completeChapter",
				courseId: requireString(input.courseId, "courseId"),
				chapterId: requireString(input.chapterId, "chapterId"),
				completed: input.completed,
			};
		}
		case "completeAndAdvance":
			return {
				action: "completeAndAdvance",
				courseId: requireString(input.courseId, "courseId"),
				chapterId: requireString(input.chapterId, "chapterId"),
			};
		case "deleteChapter":
			return {
				action: "deleteChapter",
				courseId: requireString(input.courseId, "courseId"),
				chapterId: requireString(input.chapterId, "chapterId"),
			};
		case "reviseOutline": {
			if (input.mode !== "append" && input.mode !== "replace") {
				throw new CurriculumActionError("mode must be 'append' or 'replace'");
			}
			if (!Array.isArray(input.chapters)) {
				throw new CurriculumActionError("chapters must be an array");
			}
			const chapters = input.chapters.map((raw, idx) => {
				const prefix = `chapters[${idx}]`;
				if (!isRecord(raw)) {
					throw new CurriculumActionError(`${prefix} must be an object`);
				}
				const groupTitle = optionalString(raw.groupTitle, "groupTitle", prefix);
				const keyPoints = optionalStringArray(raw.keyPoints, "keyPoints", prefix) ?? [];
				const retainChapterId = optionalString(raw.retainChapterId, "retainChapterId", prefix);
				return {
					title: requireString(raw.title, "title", prefix),
					...(groupTitle ? { groupTitle } : {}),
					keyPoints,
					...(retainChapterId ? { retainChapterId } : {}),
				} satisfies OutlineRevisionChapterInput;
			});
			return {
				action: "reviseOutline",
				courseId: requireString(input.courseId, "courseId"),
				mode: input.mode,
				baseline: requireString(input.baseline, "baseline"),
				chapters,
			};
		}
		default:
			throw new CurriculumActionError(
				`Unknown curriculum action: ${String(input.action)}`,
				400,
				"unknown_action",
			);
	}
}

// ─── State helpers ──────────────────────────────────────────────────────────

function cloneState(state: CurriculumState): CurriculumState {
	return {
		terms: state.terms.map((term) => ({ ...term })),
		courses: state.courses.map((course) => ({
			...course,
			prerequisiteCourseIds: [...course.prerequisiteCourseIds],
			assessmentProfile: { formats: [...course.assessmentProfile.formats] },
			targetRetentionBand: [course.targetRetentionBand[0], course.targetRetentionBand[1]] as [
				number,
				number,
			],
		})),
		chapters: state.chapters.map((chapter) => ({
			...chapter,
			nodeIds: [...chapter.nodeIds],
			...(chapter.keyPoints ? { keyPoints: [...chapter.keyPoints] } : {}),
			...(chapter.prerequisiteChapterIds
				? { prerequisiteChapterIds: [...chapter.prerequisiteChapterIds] }
				: {}),
			...(chapter.prerequisiteNodeIds
				? { prerequisiteNodeIds: [...chapter.prerequisiteNodeIds] }
				: {}),
		})),
		milestones: state.milestones.map((milestone) => ({
			...milestone,
			chapterIds: [...milestone.chapterIds],
			...(milestone.nodeIds ? { nodeIds: [...milestone.nodeIds] } : {}),
		})),
		constraints: state.constraints.map((constraint) => ({ ...constraint })),
		deferredNodeIdsByCourse: Object.fromEntries(
			Object.entries(state.deferredNodeIdsByCourse ?? {}).map(([courseId, nodeIds]) => [
				courseId,
				[...nodeIds],
			]),
		),
	};
}

function findCourse(state: CurriculumState, courseId: string): CourseScope {
	const course = state.courses.find((c) => c.courseId === courseId);
	if (!course) {
		throw new CurriculumActionError(`Course not found: ${courseId}`, 404, "course_not_found");
	}
	return course;
}

function findChapter(
	state: CurriculumState,
	courseId: string,
	chapterId: string,
): NaturalChapter {
	const chapter = state.chapters.find((ch) => ch.chapterId === chapterId);
	if (!chapter) {
		throw new CurriculumActionError(
			`Chapter not found: ${chapterId}`,
			404,
			"chapter_not_found",
		);
	}
	if (chapter.courseId !== courseId) {
		throw new CurriculumActionError(
			`Chapter ${chapterId} does not belong to course ${courseId}`,
			400,
			"chapter_course_mismatch",
		);
	}
	return chapter;
}

function ownChaptersSorted(
	state: CurriculumState,
	courseId: string,
): NaturalChapter[] {
	return state.chapters
		.filter((chapter) => chapter.courseId === courseId)
		.sort((a, b) => a.order - b.order || (a.chapterId < b.chapterId ? -1 : 1));
}

function nextOrder(state: CurriculumState, courseId: string): number {
	const orders = ownChaptersSorted(state, courseId).map((chapter) => chapter.order);
	return orders.length === 0 ? 1 : Math.max(...orders) + 1;
}

function setOptional<T extends object, K extends keyof T>(
	target: T,
	key: K,
	value: T[K] | null | undefined,
): void {
	if (value === undefined) return;
	if (value === null || value === "") {
		delete target[key];
		return;
	}
	target[key] = value;
}

function assignGroupTitle(chapter: NaturalChapter, groupTitle: string | null | undefined): void {
	setOptional(chapter, "groupTitle", groupTitle);
}

function requireCanvasCourseId(value: string): string {
	if (!/^\d+$/.test(value)) {
		throw new CurriculumActionError(
			"canvasCourseId must be the numeric Canvas course id as a string",
			400,
			"invalid_canvas_course_id",
		);
	}
	return value;
}

function assertCanvasCourseUnused(
	state: CurriculumState,
	canvasCourseId: string,
	exceptCourseId?: string,
): void {
	const conflict = state.courses.find(
		(course) =>
			course.canvasCourseId === canvasCourseId && course.courseId !== exceptCourseId,
	);
	if (conflict) {
		throw new CurriculumActionError(
			`Canvas course ${canvasCourseId} is already linked to ${conflict.courseId}`,
			409,
			"canvas_course_conflict",
		);
	}
}

function createChapter(
	state: CurriculumState,
	ctx: CurriculumActionContext,
	input: {
		courseId: string;
		title: string;
		order: number;
		groupTitle?: string | null;
		keyPoints?: string[] | null;
		targetDate?: string | null;
	},
): NaturalChapter {
	const keyPoints = input.keyPoints ?? [];
	const chapter: NaturalChapter = {
		chapterId: `ch_${input.courseId}_${input.order}_${ctx.nextId()}`,
		courseId: input.courseId,
		order: input.order,
		title: input.title,
		materializationStatus: "skeleton",
		nodeIds: [],
		...(input.groupTitle ? { groupTitle: input.groupTitle } : {}),
		...(keyPoints.length > 0 ? { keyPoints } : {}),
		...(input.targetDate ? { targetDate: input.targetDate } : {}),
	};
	return chapter;
}

/**
 * Removes one outline member and every active reference to it: the current
 * pointer, milestone membership and cross-course prerequisites. Graph nodes,
 * epistemic events and conversation history stay untouched.
 */
function removeChapterReferences(state: CurriculumState, chapter: NaturalChapter): void {
	state.chapters = state.chapters.filter((ch) => ch.chapterId !== chapter.chapterId);
	for (const milestone of state.milestones) {
		if (milestone.chapterIds.includes(chapter.chapterId)) {
			milestone.chapterIds = milestone.chapterIds.filter(
				(chapterId) => chapterId !== chapter.chapterId,
			);
		}
	}
	for (const ch of state.chapters) {
		if (ch.prerequisiteChapterIds?.includes(chapter.chapterId)) {
			const remaining = ch.prerequisiteChapterIds.filter(
				(chapterId) => chapterId !== chapter.chapterId,
			);
			if (remaining.length > 0) ch.prerequisiteChapterIds = remaining;
			else delete ch.prerequisiteChapterIds;
		}
	}
	for (const course of state.courses) {
		if (course.currentChapterId === chapter.chapterId) {
			delete course.currentChapterId;
		}
	}
}

function compactOrders(state: CurriculumState, courseId: string): void {
	const own = ownChaptersSorted(state, courseId);
	if (own.length === 0) return;
	const base = Math.min(...own.map((chapter) => chapter.order));
	own.forEach((chapter, idx) => {
		chapter.order = base + idx;
	});
}

// ─── Action reducer ─────────────────────────────────────────────────────────

export function applyCurriculumAction(
	state: CurriculumState,
	action: CurriculumAction,
	ctx: CurriculumActionContext,
): CurriculumActionResult {
	const next = cloneState(state);
	switch (action.action) {
		case "createTerm":
			return createTermAction(next, action, ctx);
		case "createCourse":
			return createCourseAction(next, action, ctx);
		case "updateCourse":
			return updateCourseAction(next, action);
		case "addChapter":
			return addChapterAction(next, action, ctx);
		case "editChapter":
			return editChapterAction(next, action);
		case "reorderChapters":
			return reorderChaptersAction(next, action);
		case "setCurrentChapter":
			return setCurrentChapterAction(next, action);
		case "completeChapter":
			return completeChapterAction(next, action, ctx);
		case "completeAndAdvance":
			return completeAndAdvanceAction(next, action, ctx);
		case "deleteChapter":
			return deleteChapterAction(next, action);
		case "reviseOutline":
			return reviseOutlineAction(next, action, ctx);
	}
}

function createTermAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "createTerm" }>,
	ctx: CurriculumActionContext,
): CurriculumActionResult<{ term: Term; reused: boolean }> {
	if (action.startDate > action.endDate) {
		throw new CurriculumActionError(
			"startDate must not be later than endDate",
			400,
			"invalid_term_window",
		);
	}
	const existing = state.terms.find(
		(term) =>
			term.name.trim() === action.name &&
			formatIsoDate(parseDateMs(term.startDate)!) === action.startDate &&
			formatIsoDate(parseDateMs(term.endDate)!) === action.endDate,
	);
	if (existing) {
		return { state, files: [], value: { term: existing, reused: true } };
	}
	const term: Term = {
		termId: `term_${ctx.nextId()}`,
		name: action.name,
		startDate: action.startDate,
		endDate: action.endDate,
		active: state.terms.length === 0,
	};
	state.terms = [...state.terms, term];
	return { state, files: ["terms"], value: { term, reused: false } };
}

function createCourseAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "createCourse" }>,
	ctx: CurriculumActionContext,
): CurriculumActionResult<{ course: CourseScope }> {
	const courseId = action.courseId ?? `course_${ctx.nextId()}`;
	return createCourseWithId(state, action, courseId);
}

function createCourseWithId(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "createCourse" }>,
	courseId: string,
): CurriculumActionResult<{ course: CourseScope }> {
	if (state.courses.some((course) => course.courseId === courseId)) {
		throw new CurriculumActionError(
			`Course already exists: ${courseId}`,
			409,
			"course_exists",
		);
	}
	const termId = action.termId ?? undefined;
	if (termId && !state.terms.some((term) => term.termId === termId)) {
		throw new CurriculumActionError(`Term not found: ${termId}`, 404, "term_not_found");
	}
	const canvasCourseId = action.canvasCourseId ? requireCanvasCourseId(action.canvasCourseId) : undefined;
	if (canvasCourseId) assertCanvasCourseUnused(state, canvasCourseId);

	const course: CourseScope = {
		courseId,
		title: action.title,
		memoryPoolId: DEFAULT_COURSE_MEMORY_POOL_ID,
		lifecycle: "active",
		prerequisiteCourseIds: [],
		assessmentProfile: { formats: [] },
		targetRetentionBand: [...DEFAULT_COURSE_TARGET_RETENTION_BAND] as [number, number],
		...(termId ? { termId } : {}),
		...(action.goal ? { goal: action.goal } : {}),
		...(canvasCourseId ? { canvasCourseId } : {}),
		...(action.materialDirectory ? { materialDirectory: action.materialDirectory } : {}),
	};
	state.courses = [...state.courses, course];
	return { state, files: ["courses"], value: { course } };
}

function updateCourseAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "updateCourse" }>,
): CurriculumActionResult<{ course: CourseScope }> {
	const course = findCourse(state, action.courseId);

	if (action.title !== undefined) {
		course.title = action.title;
	}
	if (action.goal !== undefined) {
		setOptional(course, "goal", action.goal);
	}
	if (action.termId !== undefined) {
		if (action.termId === null) {
			delete course.termId;
		} else {
			if (!state.terms.some((term) => term.termId === action.termId)) {
				throw new CurriculumActionError(
					`Term not found: ${action.termId}`,
					404,
					"term_not_found",
				);
			}
			course.termId = action.termId;
		}
	}
	if (action.canvasCourseId !== undefined) {
		if (action.canvasCourseId === null) {
			delete course.canvasCourseId;
		} else {
			const canvasCourseId = requireCanvasCourseId(action.canvasCourseId);
			assertCanvasCourseUnused(state, canvasCourseId, course.courseId);
			course.canvasCourseId = canvasCourseId;
		}
	}
	if (action.materialDirectory !== undefined) {
		setOptional(course, "materialDirectory", action.materialDirectory);
	}
	if (action.lifecycle !== undefined) {
		course.lifecycle = action.lifecycle;
	}
	return { state, files: ["courses"], value: { course } };
}

function addChapterAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "addChapter" }>,
	ctx: CurriculumActionContext,
): CurriculumActionResult<{ chapter: NaturalChapter }> {
	findCourse(state, action.courseId);
	const chapter = createChapter(state, ctx, {
		courseId: action.courseId,
		title: action.title,
		order: nextOrder(state, action.courseId),
		groupTitle: action.groupTitle,
		keyPoints: action.keyPoints,
		targetDate: action.targetDate,
	});
	state.chapters = [...state.chapters, chapter];
	return { state, files: ["courses"], value: { chapter } };
}

function editChapterAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "editChapter" }>,
): CurriculumActionResult<{ chapter: NaturalChapter }> {
	const chapter = findChapter(state, action.courseId, action.chapterId);
	if (action.title !== undefined) chapter.title = action.title;
	if (action.groupTitle !== undefined) assignGroupTitle(chapter, action.groupTitle);
	if (action.keyPoints !== undefined) {
		if (action.keyPoints === null || action.keyPoints.length === 0) delete chapter.keyPoints;
		else chapter.keyPoints = [...action.keyPoints];
	}
	if (action.targetDate !== undefined) {
		setOptional(chapter, "targetDate", action.targetDate);
	}
	return { state, files: ["courses"], value: { chapter } };
}

function reorderChaptersAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "reorderChapters" }>,
): CurriculumActionResult<{ course: CourseScope; chapters: NaturalChapter[] }> {
	const course = findCourse(state, action.courseId);
	const own = ownChaptersSorted(state, course.courseId);
	const ownIds = new Set(own.map((chapter) => chapter.chapterId));
	if (ownIds.size !== action.chapterIds.length || new Set(action.chapterIds).size !== action.chapterIds.length) {
		throw new CurriculumActionError(
			"chapterIds must be a full permutation of the course's chapters",
			400,
			"invalid_chapter_order",
		);
	}
	for (const chapterId of action.chapterIds) {
		if (!ownIds.has(chapterId)) {
			throw new CurriculumActionError(
				`Chapter ${chapterId} does not belong to course ${course.courseId}`,
				400,
				"chapter_course_mismatch",
			);
		}
	}
	if (action.groupTitle !== undefined && !action.movedChapterId) {
		throw new CurriculumActionError(
			"groupTitle requires movedChapterId",
			400,
			"missing_moved_chapter",
		);
	}
	const base = Math.min(...own.map((chapter) => chapter.order));
	const byId = new Map(state.chapters.map((chapter) => [chapter.chapterId, chapter]));
	action.chapterIds.forEach((chapterId, idx) => {
		const chapter = byId.get(chapterId)!;
		chapter.order = base + idx;
	});
	if (action.movedChapterId) {
		const moved = findChapter(state, course.courseId, action.movedChapterId);
		assignGroupTitle(moved, action.groupTitle);
	}
	const chapters = ownChaptersSorted(state, course.courseId);
	return { state, files: ["courses"], value: { course, chapters } };
}

function setCurrentChapterAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "setCurrentChapter" }>,
): CurriculumActionResult<{ course: CourseScope }> {
	const course = findCourse(state, action.courseId);
	if (action.expectedCurrentChapterId !== undefined) {
		const actualCurrentChapterId = course.currentChapterId ?? null;
		if (actualCurrentChapterId !== action.expectedCurrentChapterId) {
			throw new CurriculumActionError(
				"The current chapter changed; refresh and review it again",
				409,
				"stale_current_chapter",
			);
		}
	}
	if (action.chapterId === null) {
		delete course.currentChapterId;
		return { state, files: ["courses"], value: { course } };
	}
	const chapter = findChapter(state, course.courseId, action.chapterId);
	if (chapter.completedAt) {
		throw new CurriculumActionError(
			"Cannot point the current chapter at a completed chapter",
			400,
			"chapter_completed",
		);
	}
	course.currentChapterId = chapter.chapterId;
	return { state, files: ["courses"], value: { course } };
}

function completeChapterAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "completeChapter" }>,
	ctx: CurriculumActionContext,
): CurriculumActionResult<{ chapter: NaturalChapter; courseId: string }> {
	const course = findCourse(state, action.courseId);
	const chapter = findChapter(state, course.courseId, action.chapterId);
	if (action.completed) {
		if (!chapter.completedAt) chapter.completedAt = ctx.nowIso;
		chapter.completionSource = "manual";
		delete chapter.autoCompletionDismissedAt;
		if (course.currentChapterId === chapter.chapterId) delete course.currentChapterId;
	} else {
		delete chapter.completedAt;
		delete chapter.completionSource;
		chapter.autoCompletionDismissedAt = ctx.nowIso;
	}
	return { state, files: ["courses"], value: { chapter, courseId: course.courseId } };
}

function completeAndAdvanceAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "completeAndAdvance" }>,
	ctx: CurriculumActionContext,
): CurriculumActionResult<{
	chapter: NaturalChapter;
	courseId: string;
	currentChapterId: string | null;
}> {
	const course = findCourse(state, action.courseId);
	const chapter = findChapter(state, course.courseId, action.chapterId);
	if (course.currentChapterId !== chapter.chapterId) {
		throw new CurriculumActionError(
			"Only the current chapter can be completed and advanced",
			409,
			"not_current_chapter",
		);
	}
	if (!chapter.completedAt) chapter.completedAt = ctx.nowIso;
	chapter.completionSource = "manual";
	delete chapter.autoCompletionDismissedAt;
	const next = state.chapters
		.filter((candidate) => candidate.courseId === course.courseId)
		.sort((a, b) => a.order - b.order)
		.find((candidate) => candidate.order > chapter.order && !candidate.completedAt);
	if (next) {
		course.currentChapterId = next.chapterId;
	} else {
		delete course.currentChapterId;
	}
	return {
		state,
		files: ["courses"],
		value: {
			chapter,
			courseId: course.courseId,
			currentChapterId: course.currentChapterId ?? null,
		},
	};
}

function deleteChapterAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "deleteChapter" }>,
): CurriculumActionResult<{ courseId: string; chapterId: string; chapters: NaturalChapter[] }> {
	const chapter = findChapter(state, action.courseId, action.chapterId);
	removeChapterReferences(state, chapter);
	compactOrders(state, chapter.courseId);
	return {
		state,
		files: ["courses"],
		value: {
			courseId: chapter.courseId,
			chapterId: chapter.chapterId,
			chapters: ownChaptersSorted(state, chapter.courseId),
		},
	};
}

interface ResolvedRevisionEntry {
	input: OutlineRevisionChapterInput;
	existing?: NaturalChapter;
}

/** Auto-retain only on a unique, exactly matching (trimmed) title. */
function resolveRevisionEntries(
	state: CurriculumState,
	courseId: string,
	inputs: OutlineRevisionChapterInput[],
): ResolvedRevisionEntry[] {
	const own = ownChaptersSorted(state, courseId);
	const ownById = new Map(own.map((chapter) => [chapter.chapterId, chapter]));
	const explicitRetains = new Set<string>();
	for (const input of inputs) {
		if (!input.retainChapterId) continue;
		const existing = ownById.get(input.retainChapterId);
		if (!existing) {
			throw new CurriculumActionError(
				`Chapter ${input.retainChapterId} does not belong to course ${courseId}`,
				400,
				"unknown_retained_chapter",
			);
		}
		if (explicitRetains.has(input.retainChapterId)) {
			throw new CurriculumActionError(
				`Chapter ${input.retainChapterId} is retained more than once`,
				400,
				"duplicate_retained_chapter",
			);
		}
		explicitRetains.add(input.retainChapterId);
	}

	const pendingTitleCounts = new Map<string, number>();
	for (const input of inputs) {
		if (input.retainChapterId) continue;
		pendingTitleCounts.set(input.title, (pendingTitleCounts.get(input.title) ?? 0) + 1);
	}
	const candidateByTitle = new Map<string, NaturalChapter>();
	for (const chapter of own) {
		if (explicitRetains.has(chapter.chapterId)) continue;
		const title = chapter.title.trim();
		const prev = candidateByTitle.get(title);
		if (prev) {
			candidateByTitle.delete(title);
			candidateByTitle.set(`${title}\u0000ambiguous:${chapter.chapterId}`, chapter);
			continue;
		}
		candidateByTitle.set(title, chapter);
	}

	const usedRetains = new Set(explicitRetains);
	return inputs.map((input) => {
		if (input.retainChapterId) {
			return { input, existing: ownById.get(input.retainChapterId) };
		}
		if (pendingTitleCounts.get(input.title) === 1) {
			const candidate = candidateByTitle.get(input.title.trim());
			if (candidate && !usedRetains.has(candidate.chapterId)) {
				usedRetains.add(candidate.chapterId);
				return { input, existing: candidate };
			}
		}
		return { input };
	});
}

function reviseOutlineAction(
	state: CurriculumState,
	action: Extract<CurriculumAction, { action: "reviseOutline" }>,
	ctx: CurriculumActionContext,
): CurriculumActionResult<{
	mode: "append" | "replace";
	created: NaturalChapter[];
	retained: string[];
	removed: string[];
}> {
	const course = findCourse(state, action.courseId);
	if (action.mode === "replace" && action.chapters.length === 0) {
		throw new CurriculumActionError(
			"Cannot replace an outline with an empty one",
			400,
			"empty_outline",
		);
	}

	const term = course.termId
		? state.terms.find((candidate) => candidate.termId === course.termId)
		: undefined;
	const window = resolveCourseWindow({}, term);

	if (action.mode === "append") {
		let order = nextOrder(state, course.courseId);
		const existingCount = ownChaptersSorted(state, course.courseId).length;
		const dates = distributeTargetDates(
			existingCount + action.chapters.length,
			window.startDate,
			window.endDate,
		);
		const created: NaturalChapter[] = [];
		for (const [idx, input] of action.chapters.entries()) {
			const chapter = createChapter(state, ctx, {
				courseId: course.courseId,
				title: input.title,
				order: order++,
				groupTitle: input.groupTitle,
				keyPoints: input.keyPoints,
				targetDate: dates[existingCount + idx],
			});
			state.chapters.push(chapter);
			created.push(chapter);
		}
		return {
			state,
			files: ["courses"],
			value: { mode: "append", created, retained: [], removed: [] },
		};
	}

	const resolved = resolveRevisionEntries(state, course.courseId, action.chapters);
	const retainedIds = new Set(
		resolved.flatMap((entry) => (entry.existing ? [entry.existing.chapterId] : [])),
	);
	const removedChapters = ownChaptersSorted(state, course.courseId).filter(
		(chapter) => !retainedIds.has(chapter.chapterId),
	);
	for (const chapter of removedChapters) {
		removeChapterReferences(state, chapter);
	}

	const existingOrders = ownChaptersSorted(state, course.courseId).map(
		(chapter) => chapter.order,
	);
	const base = existingOrders.length > 0 ? Math.min(...existingOrders) : 1;
	const dates = distributeTargetDates(
		resolved.length,
		window.startDate,
		window.endDate,
	);
	const created: NaturalChapter[] = [];
	resolved.forEach((entry, idx) => {
		if (entry.existing) {
			entry.existing.order = base + idx;
			entry.existing.title = entry.input.title;
			assignGroupTitle(entry.existing, entry.input.groupTitle);
			if (entry.input.keyPoints.length > 0) {
				entry.existing.keyPoints = [...entry.input.keyPoints];
			} else {
				delete entry.existing.keyPoints;
			}
			return;
		}
		const chapter = createChapter(state, ctx, {
			courseId: course.courseId,
			title: entry.input.title,
			order: base + idx,
			groupTitle: entry.input.groupTitle,
			keyPoints: entry.input.keyPoints,
			targetDate: dates[idx],
		});
		state.chapters.push(chapter);
		created.push(chapter);
	});

	const courseChapters = ownChaptersSorted(state, course.courseId);
	if (course.currentChapterId && !courseChapters.some((ch) => ch.chapterId === course.currentChapterId)) {
		delete course.currentChapterId;
	}

	return {
		state,
		files: ["courses"],
		value: {
			mode: "replace",
			created,
			retained: [...retainedIds],
			removed: removedChapters.map((chapter) => chapter.chapterId),
		},
	};
}

// ─── Post-write invariants ──────────────────────────────────────────────────

/**
 * Structural invariants every written curriculum must satisfy. Violations mean
 * the file on disk is inconsistent; the caller refuses the write rather than
 * persisting something worse.
 */
export function assertValidCurriculumState(state: CurriculumState): void {
	const fail: (message: string) => never = (message) => {
		throw new CurriculumActionError(message, 409, "curriculum_inconsistent");
	};
	const unique = (values: string[]): boolean => new Set(values).size === values.length;

	if (!unique(state.terms.map((term) => term.termId))) fail("Duplicate term id");
	if (!unique(state.courses.map((course) => course.courseId))) fail("Duplicate course id");
	if (!unique(state.chapters.map((chapter) => chapter.chapterId))) fail("Duplicate chapter id");
	if (!unique(state.milestones.map((milestone) => milestone.milestoneId))) {
		fail("Duplicate milestone id");
	}

	const termIds = new Set(state.terms.map((term) => term.termId));
	const courseIds = new Set(state.courses.map((course) => course.courseId));
	const chapterById = new Map(state.chapters.map((chapter) => [chapter.chapterId, chapter]));
	const ordersByCourse = new Map<string, Set<number>>();

	for (const course of state.courses) {
		if (course.termId !== undefined && !termIds.has(course.termId)) {
			fail(`Course ${course.courseId} references a missing term`);
		}
		if (course.canvasCourseId !== undefined && !/^\d+$/.test(course.canvasCourseId)) {
			fail(`Course ${course.courseId} has a non-numeric canvasCourseId`);
		}
	}
	const canvasIds = state.courses.flatMap((course) =>
		course.canvasCourseId ? [course.canvasCourseId] : [],
	);
	if (!unique(canvasIds)) fail("Duplicate canvasCourseId");

	for (const chapter of state.chapters) {
		if (!courseIds.has(chapter.courseId)) {
			fail(`Chapter ${chapter.chapterId} references a missing course`);
		}
		if (!Number.isFinite(chapter.order)) {
			fail(`Chapter ${chapter.chapterId} has a non-numeric order`);
		}
		const orders = ordersByCourse.get(chapter.courseId) ?? new Set<number>();
		if (orders.has(chapter.order)) {
			fail(`Course ${chapter.courseId} repeats chapter order ${chapter.order}`);
		}
		orders.add(chapter.order);
		ordersByCourse.set(chapter.courseId, orders);
		for (const key of [
			"targetDate",
			"completedAt",
			"autoCompletionDismissedAt",
			"externallyCoveredAt",
			"lectureFollowAt",
			"lectureCoverageRevertedAt",
		] as const) {
			const value = chapter[key];
			if (value !== undefined && !Number.isFinite(Date.parse(value))) {
				fail(`Chapter ${chapter.chapterId} has an invalid ${key}`);
			}
		}
		if (
			chapter.completionSource !== undefined &&
			chapter.completionSource !== "auto" &&
			chapter.completionSource !== "manual"
		) {
			fail(`Chapter ${chapter.chapterId} has an invalid completionSource`);
		}
	}

	for (const course of state.courses) {
		if (!course.currentChapterId) continue;
		const chapter = chapterById.get(course.currentChapterId);
		if (!chapter || chapter.courseId !== course.courseId) {
			fail(`Course ${course.courseId} points at a chapter it does not own`);
		}
		if (chapter.completedAt) {
			fail(`Course ${course.courseId} points at a completed chapter`);
		}
	}

	for (const milestone of state.milestones) {
		if (!courseIds.has(milestone.courseId)) {
			fail(`Milestone ${milestone.milestoneId} references a missing course`);
		}
		for (const chapterId of milestone.chapterIds) {
			const chapter = chapterById.get(chapterId);
			if (!chapter || chapter.courseId !== milestone.courseId) {
				fail(
					`Milestone ${milestone.milestoneId} references chapter ${chapterId} outside its course`,
				);
			}
		}
	}
}
