/**
 * CurriculumStore — atomic persistence for L0 curriculum skeleton (`terms.json`,
 * `courses.json`) and active schedule constraints/patches (`constraints.json`).
 *
 * Implements `CurriculumStore` from `src/core/ports.ts` using paths centralized
 * in `config.ts` (`CURRICULUM_FILES`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CURRICULUM_FILES } from "../../config.ts";
import type { CurriculumState } from "../core/curriculum/model.ts";
import type {
	CourseScope,
	Milestone,
	NaturalChapter,
	ScheduleConstraint,
	SchedulePatch,
	Term,
} from "../core/contracts/curriculum.ts";
import type {
	CurriculumConstraintsSnapshot,
	CurriculumCoursesSnapshot,
	CurriculumCoursesWriteOptions,
	CurriculumStore,
} from "../core/ports.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import { extendOutlineHistory, readOutlineHistory } from "./dtudy-outline-versions.ts";
import { readResearchProfiles, updateResearchProfiles } from "./dtudy-course-research.ts";

export interface CurriculumStorePaths {
	terms: string;
	courses: string;
	constraints: string;
}

/** Raised when a curriculum file exists but cannot be read as valid JSON. */
export class CurriculumFileError extends Error {
	readonly file: string;

	constructor(file: string, message: string) {
		super(message);
		this.name = "CurriculumFileError";
		this.file = file;
	}
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Reads one curriculum file. A missing file is a new, empty curriculum; a
 * corrupt or unreadable file is an error, because writing over it would destroy
 * the owner's data.
 */
function readJsonFile(file: string): unknown {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new CurriculumFileError(file, `Cannot read curriculum file ${file}`);
	}
	try {
		return JSON.parse(raw);
	} catch {
		throw new CurriculumFileError(file, `Curriculum file is not valid JSON: ${file}`);
	}
}

function requireArray<T>(file: string, value: unknown, key: string): T[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		throw new CurriculumFileError(file, `${file} has a non-array ${key}`);
	}
	return value as T[];
}

function writeJsonAtomic(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, `${JSON.stringify(value, null, "\t")}\n`);
	removeLeftoverTemps(file);
}

function emptyCoursesSnapshot(): CurriculumCoursesSnapshot {
	return {
		courses: [],
		chapters: [],
		milestones: [],
		deferredNodeIdsByCourse: {},
	};
}

function emptyConstraintsSnapshot(): CurriculumConstraintsSnapshot {
	return {
		constraints: [],
		patches: [],
	};
}

/**
 * Creates a `CurriculumStore` adapter bound to the given file paths
 * (defaults to `CURRICULUM_FILES` from `config.ts`).
 */
export function createCurriculumStore(
	paths: CurriculumStorePaths = CURRICULUM_FILES,
): CurriculumStore {
	return {
		readTerms(): Term[] {
			const parsed = readJsonFile(paths.terms);
			if (parsed === null) return [];
			if (Array.isArray(parsed)) return parsed as Term[];
			if (isRecord(parsed)) return requireArray<Term>(paths.terms, parsed.terms, "terms");
			throw new CurriculumFileError(paths.terms, `${paths.terms} is not a term record`);
		},

		writeTerms(terms: ReadonlyArray<Term>): void {
			writeJsonAtomic(paths.terms, { terms: [...terms] });
		},

		readCourses(): CurriculumCoursesSnapshot {
			const parsed = readJsonFile(paths.courses);
			if (parsed === null) return emptyCoursesSnapshot();
			if (!isRecord(parsed)) {
				throw new CurriculumFileError(
					paths.courses,
					`${paths.courses} is not a curriculum record`,
				);
			}
			const courses = requireArray<CourseScope>(paths.courses, parsed.courses, "courses");
			const chapters = requireArray<NaturalChapter>(paths.courses, parsed.chapters, "chapters");
			const milestones = requireArray<Milestone>(paths.courses, parsed.milestones, "milestones");
			const deferredNodeIdsByCourse = isRecord(parsed.deferredNodeIdsByCourse)
				? (parsed.deferredNodeIdsByCourse as Record<string, string[]>)
				: {};
			let outlineHistory;
			let researchProfiles;
			try { outlineHistory = readOutlineHistory(parsed.outlineHistory); }
			catch { throw new CurriculumFileError(paths.courses, "Curriculum outline history is invalid or unsupported"); }
			try { researchProfiles = readResearchProfiles(parsed.researchProfiles); }
			catch { throw new CurriculumFileError(paths.courses, "Curriculum research records are invalid or unsupported"); }
			return {
				courses,
				chapters,
				milestones,
				deferredNodeIdsByCourse,
				...(outlineHistory ? { outlineHistory } : {}),
				...(researchProfiles ? { researchProfiles } : {}),
			};
		},

		writeCourses(snapshot: CurriculumCoursesSnapshot, options?: CurriculumCoursesWriteOptions): void {
			const previous = this.readCourses();
			const next = extendOutlineHistory(previous, {
				courses: [...snapshot.courses],
				chapters: [...snapshot.chapters],
				milestones: [...snapshot.milestones],
				deferredNodeIdsByCourse: snapshot.deferredNodeIdsByCourse ?? {},
			}, options?.restoredFromVersionId);
			const researchProfiles = updateResearchProfiles(previous.researchProfiles, options?.researchProfile);
			writeJsonAtomic(paths.courses, { ...next, ...(researchProfiles ? { researchProfiles } : {}) });
		},

		readConstraints(): CurriculumConstraintsSnapshot {
			const parsed = readJsonFile(paths.constraints);
			if (parsed === null) return emptyConstraintsSnapshot();
			if (!isRecord(parsed)) {
				throw new CurriculumFileError(
					paths.constraints,
					`${paths.constraints} is not a constraints record`,
				);
			}
			const constraints = requireArray<ScheduleConstraint>(
				paths.constraints,
				parsed.constraints,
				"constraints",
			);
			const patches = requireArray<SchedulePatch>(paths.constraints, parsed.patches, "patches");
			return { constraints, patches };
		},

		writeConstraints(snapshot: CurriculumConstraintsSnapshot): void {
			writeJsonAtomic(paths.constraints, {
				constraints: [...snapshot.constraints],
				patches: [...snapshot.patches],
			});
		},

		readState(): CurriculumState {
			const terms = this.readTerms();
			const { courses, chapters, milestones, deferredNodeIdsByCourse } = this.readCourses();
			const { constraints } = this.readConstraints();
			return {
				terms,
				courses,
				chapters,
				milestones,
				constraints,
				deferredNodeIdsByCourse,
			};
		},

		writeState(state: CurriculumState): void {
			const existingConstraints = this.readConstraints();
			this.writeTerms(state.terms);
			this.writeCourses({
				courses: state.courses,
				chapters: state.chapters,
				milestones: state.milestones,
				deferredNodeIdsByCourse: state.deferredNodeIdsByCourse ?? {},
			});
			this.writeConstraints({
				constraints: state.constraints,
				patches: existingConstraints.patches,
			});
		},
	};
}

export const curriculumStore: CurriculumStore = createCurriculumStore();
