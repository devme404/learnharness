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
	CurriculumStore,
} from "../core/ports.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";

export interface CurriculumStorePaths {
	terms: string;
	courses: string;
	constraints: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readJsonFile(file: string): unknown {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8");
	} catch {
		return null;
	}
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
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
			if (Array.isArray(parsed)) return parsed as Term[];
			if (isRecord(parsed) && Array.isArray(parsed.terms)) return parsed.terms as Term[];
			return [];
		},

		writeTerms(terms: ReadonlyArray<Term>): void {
			writeJsonAtomic(paths.terms, { terms: [...terms] });
		},

		readCourses(): CurriculumCoursesSnapshot {
			const parsed = readJsonFile(paths.courses);
			if (!isRecord(parsed)) return emptyCoursesSnapshot();
			const courses = Array.isArray(parsed.courses) ? (parsed.courses as CourseScope[]) : [];
			const chapters = Array.isArray(parsed.chapters) ? (parsed.chapters as NaturalChapter[]) : [];
			const milestones = Array.isArray(parsed.milestones) ? (parsed.milestones as Milestone[]) : [];
			const deferredNodeIdsByCourse = isRecord(parsed.deferredNodeIdsByCourse)
				? (parsed.deferredNodeIdsByCourse as Record<string, string[]>)
				: {};
			return {
				courses,
				chapters,
				milestones,
				deferredNodeIdsByCourse,
			};
		},

		writeCourses(snapshot: CurriculumCoursesSnapshot): void {
			writeJsonAtomic(paths.courses, {
				courses: [...snapshot.courses],
				chapters: [...snapshot.chapters],
				milestones: [...snapshot.milestones],
				deferredNodeIdsByCourse: snapshot.deferredNodeIdsByCourse ?? {},
			});
		},

		readConstraints(): CurriculumConstraintsSnapshot {
			const parsed = readJsonFile(paths.constraints);
			if (!isRecord(parsed)) return emptyConstraintsSnapshot();
			const constraints = Array.isArray(parsed.constraints)
				? (parsed.constraints as ScheduleConstraint[])
				: [];
			const patches = Array.isArray(parsed.patches)
				? (parsed.patches as SchedulePatch[])
				: [];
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
