/**
 * Curriculum read/write service.
 *
 * The browser never posts the whole curriculum back. One named action is
 * re-read, reduced by a pure function, validated and written inside the ledger
 * write lock; `curriculum-changed` / `queue-changed` are emitted only after the
 * lock is released, so a subscriber's refresh cannot re-enter the write path.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	applyCurriculumAction,
	assertValidCurriculumState,
	CurriculumActionError,
	type CurriculumState,
	DEFAULT_COURSE_MEMORY_POOL_ID,
	DEFAULT_COURSE_TARGET_RETENTION_BAND,
	distributeTargetDates,
	type CourseScope,
	type CurriculumAction,
	type CurriculumOverviewData,
	type Milestone,
	type NaturalChapter,
	type ScheduleConstraint,
	type SchedulePatch,
	type Term,
} from "../core/index.ts";
import { formatIsoDate, normalizeDateOnly, parseDateMs } from "../core/curriculum/schedule-window.ts";
import { emit } from "../core/events.ts";
import type { CurriculumStore } from "../core/ports.ts";
import { CurriculumFileError } from "../store/curriculum.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

export type CurriculumOverview = CurriculumOverviewData & {
	deferredNodeIdsByCourse: Record<string, string[]>;
};

export interface CurriculumServiceDeps {
	curriculumStore?: CurriculumStore;
	writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
}

function resolveDeps(deps: CurriculumServiceDeps = {}): Required<CurriculumServiceDeps> {
	return {
		curriculumStore: deps.curriculumStore ?? stores.curriculumStore,
		writeLock: deps.writeLock ?? withLedgerWriteLock,
	};
}

function readOverview(curriculumStore: CurriculumStore): CurriculumOverview {
	const coursesSnap = curriculumStore.readCourses();
	const constraintsSnap = curriculumStore.readConstraints();
	return {
		terms: curriculumStore.readTerms(),
		courses: coursesSnap.courses,
		chapters: coursesSnap.chapters,
		milestones: coursesSnap.milestones,
		constraints: constraintsSnap.constraints,
		patches: constraintsSnap.patches,
		deferredNodeIdsByCourse: coursesSnap.deferredNodeIdsByCourse ?? {},
	};
}

export function getCurriculumOverview(
	deps: CurriculumServiceDeps = {},
): CurriculumOverview {
	return readOverview(resolveDeps(deps).curriculumStore);
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * Stable summary of the target course, its ordered chapters and its
 * milestones. An outline preview carries this value; a write recomputes it
 * inside the lock and refuses a stale preview.
 */
export function curriculumBaselineDigest(state: CurriculumState, courseId: string): string {
	const course = state.courses.find((candidate) => candidate.courseId === courseId) ?? null;
	const chapters = state.chapters
		.filter((chapter) => chapter.courseId === courseId)
		.sort((a, b) => a.order - b.order || (a.chapterId < b.chapterId ? -1 : 1));
	const milestones = state.milestones
		.filter((milestone) => milestone.courseId === courseId)
		.sort((a, b) => (a.milestoneId < b.milestoneId ? -1 : 1));
	return createHash("sha256")
		.update(stableStringify({ course, chapters, milestones }))
		.digest("hex");
}

/** The baseline the browser must echo back when previewing a revision. */
export function courseBaseline(
	courseId: string,
	deps: CurriculumServiceDeps = {},
): string {
	return courseBaselineSnapshot(courseId, deps).baseline;
}

/** A revision editor must pair the exact chapters it is previewing with their baseline. */
export function courseBaselineSnapshot(courseId: string, deps: CurriculumServiceDeps = {}) {
	const state = resolveDeps(deps).curriculumStore.readState();
	return {
		baseline: curriculumBaselineDigest(state, courseId),
		chapters: state.chapters.filter((chapter) => chapter.courseId === courseId).sort((a, b) => a.order - b.order),
	};
}

export interface RunCurriculumActionResult<V = unknown> {
	ok: true;
	curriculum: CurriculumOverview;
	value: V;
}

export async function runCurriculumAction<V = unknown>(
	action: CurriculumAction,
	deps: CurriculumServiceDeps = {},
): Promise<RunCurriculumActionResult<V>> {
	const { curriculumStore, writeLock } = resolveDeps(deps);
	const { overview, value } = await writeLock(() => {
		const state = curriculumStore.readState();
		if (action.action === "reviseOutline") {
			const digest = curriculumBaselineDigest(state, action.courseId);
			if (digest !== action.baseline) {
				throw new CurriculumActionError(
					"This outline preview is stale; refresh and review it again",
					409,
					"stale_outline_preview",
				);
			}
		}
		const result = applyCurriculumAction(state, action, {
			nowIso: new Date().toISOString(),
			nextId: () => randomBytes(4).toString("hex"),
		});
		assertValidCurriculumState(result.state);
		for (const file of new Set(result.files)) {
			if (file === "terms") {
				curriculumStore.writeTerms(result.state.terms);
			} else {
				curriculumStore.writeCourses({
					courses: result.state.courses,
					chapters: result.state.chapters,
					milestones: result.state.milestones,
					deferredNodeIdsByCourse: result.state.deferredNodeIdsByCourse ?? {},
				});
			}
		}
		return { overview: readOverview(curriculumStore), value: result.value as V };
	});

	emit("curriculum-changed", {});
	emit("queue-changed", {});
	return { ok: true, curriculum: overview, value };
}

// ─── Syllabus import ────────────────────────────────────────────────────────

export interface ImportOutlineChapter {
	title: string;
	groupTitle?: string;
	keyPoints: string[];
}

export interface ImportOutlineMilestone {
	title: string;
	dueDate: string;
	kind: Milestone["kind"];
}

export interface ImportCourseOutlineInput {
	courseTitle: string;
	courseId?: string;
	/** Explicitly selected existing term. Never inferred from a title. */
	termId?: string;
	/** Creates a new term (its range comes from `startDate`/`endDate`). */
	termName?: string;
	startDate?: string;
	endDate?: string;
	chapters: ImportOutlineChapter[];
	milestones: ImportOutlineMilestone[];
}

export interface ImportCourseOutlineResult {
	term?: Term;
	course: CourseScope;
	chapters: NaturalChapter[];
	milestones: Milestone[];
}

function slugifyId(raw: string, fallbackPrefix: string): string {
	const slug = raw
		.normalize("NFKC")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return slug || `${fallbackPrefix}_${randomBytes(4).toString("hex")}`;
}

function requireWindow(
	startDate: string | undefined,
	endDate: string | undefined,
): { startDate: string; endDate: string } | null {
	if (!startDate && !endDate) return null;
	if (!startDate || !endDate) {
		throw new CurriculumActionError(
			"startDate and endDate must be provided together",
			400,
			"incomplete_course_window",
		);
	}
	const start = normalizeDateOnly(startDate);
	const end = normalizeDateOnly(endDate);
	if (start === null || end === null) {
		throw new CurriculumActionError(
			"startDate and endDate must be parseable dates",
			400,
			"invalid_course_window",
		);
	}
	if (start > end) {
		throw new CurriculumActionError(
			"startDate must not be later than endDate",
			400,
			"invalid_course_window",
		);
	}
	return { startDate: start, endDate: end };
}

/**
 * Creates a course from a parsed outline. The merge happens inside the write
 * lock against freshly read data, so a concurrent edit cannot be overwritten
 * by a snapshot taken before parsing.
 */
export async function importCourseOutline(
	input: ImportCourseOutlineInput,
	deps: CurriculumServiceDeps = {},
): Promise<ImportCourseOutlineResult> {
	const { curriculumStore, writeLock } = resolveDeps(deps);
	if (!input.courseTitle.trim()) {
		throw new CurriculumActionError("courseTitle must be a non-empty string");
	}
	if (input.chapters.length === 0) {
		throw new CurriculumActionError(
			"At least one chapter is required to create a course",
			400,
			"empty_outline",
		);
	}
	const explicitWindow = requireWindow(input.startDate, input.endDate);

	const result = await writeLock(() => {
		const state = curriculumStore.readState();
		const courseId = input.courseId?.trim() || slugifyId(input.courseTitle, "course");
		if (state.courses.some((course) => course.courseId === courseId)) {
			throw new CurriculumActionError(
				`Course already exists: ${courseId}. Revise its outline instead of importing again.`,
				409,
				"course_exists",
			);
		}

		let term: Term | undefined;
		if (input.termId) {
			term = state.terms.find((candidate) => candidate.termId === input.termId);
			if (!term) {
				throw new CurriculumActionError(
					`Term not found: ${input.termId}`,
					404,
					"term_not_found",
				);
			}
		} else if (input.termName) {
			if (!explicitWindow) {
				throw new CurriculumActionError(
					"A new term needs a startDate and endDate",
					400,
					"missing_term_window",
				);
			}
			term = {
				termId: `term_${randomBytes(4).toString("hex")}`,
				name: input.termName.trim(),
				startDate: explicitWindow.startDate,
				endDate: explicitWindow.endDate,
				active: !state.terms.some((candidate) => candidate.active),
			};
		}

		// An existing term's dates are never rewritten; the explicit course window
		// wins for chapter distribution, otherwise the term range applies.
		const window = explicitWindow
			? explicitWindow
			: term
				? {
						startDate: formatIsoDate(parseDateMs(term.startDate) ?? Date.now()),
						endDate: formatIsoDate(parseDateMs(term.endDate) ?? Date.now()),
					}
				: null;

		const targetDates = window
			? distributeTargetDates(input.chapters.length, window.startDate, window.endDate)
			: [];

		const chapters: NaturalChapter[] = input.chapters.map((parsed, idx) => ({
			chapterId: `ch_${courseId}_${idx + 1}_${randomBytes(3).toString("hex")}`,
			courseId,
			order: idx + 1,
			title: parsed.title,
			materializationStatus: "skeleton",
			nodeIds: [],
			...(parsed.groupTitle ? { groupTitle: parsed.groupTitle } : {}),
			...(parsed.keyPoints.length > 0 ? { keyPoints: [...parsed.keyPoints] } : {}),
			...(targetDates[idx] ? { targetDate: targetDates[idx]! } : {}),
		}));

		const milestones: Milestone[] = input.milestones.map((milestone, idx) => ({
			milestoneId: `ms_${courseId}_${idx + 1}_${randomBytes(3).toString("hex")}`,
			courseId,
			title: milestone.title,
			kind: milestone.kind,
			dueDate: milestone.dueDate,
			chapterIds: [],
		}));

		const course: CourseScope = {
			courseId,
			title: input.courseTitle.trim(),
			memoryPoolId: DEFAULT_COURSE_MEMORY_POOL_ID,
			lifecycle: "active",
			prerequisiteCourseIds: [],
			assessmentProfile: {
				formats: [...new Set(milestones.map((milestone) => milestone.kind))],
			},
			targetRetentionBand: [...DEFAULT_COURSE_TARGET_RETENTION_BAND] as [number, number],
			...(term ? { termId: term.termId } : {}),
		};

		const nextState: CurriculumState = {
			...state,
			terms: term && !input.termId ? [...state.terms, term] : state.terms,
			courses: [...state.courses, course],
			chapters: [...state.chapters, ...chapters],
			milestones: [...state.milestones, ...milestones],
		};
		assertValidCurriculumState(nextState);
		if (term && !input.termId) curriculumStore.writeTerms(nextState.terms);
		curriculumStore.writeCourses({
			courses: nextState.courses,
			chapters: nextState.chapters,
			milestones: nextState.milestones,
			deferredNodeIdsByCourse: nextState.deferredNodeIdsByCourse ?? {},
		});
		return { term, course, chapters, milestones };
	});

	emit("curriculum-changed", { courseId: result.course.courseId });
	emit("queue-changed", { courseId: result.course.courseId });
	return result;
}

export { CurriculumActionError, CurriculumFileError };
