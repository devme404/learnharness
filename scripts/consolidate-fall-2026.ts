#!/usr/bin/env tsx
/**
 * One-off Fall 2026 term consolidation (D2.1).
 *
 * Four Fall 2026 term records accumulated for the same study window. This tool
 * merges the three stale records into the one active record and re-points the
 * three courses at it. It is a local maintenance tool for one known dataset,
 * not a general migration:
 *
 *  - `--data-dir <dir>` is required. Nothing is scanned and nothing outside
 *    that directory is read.
 *  - Dry run by default; `--apply` performs the two writes.
 *  - The baseline is checked first. Any mismatch, extra reference, budget
 *    conflict or unknown same-name term is reported and the tool refuses to
 *    guess a merge.
 *  - `courses.json` is written and verified before `terms.json`; a rerun after
 *    the first half is supported and an already-merged dataset is a no-op.
 *  - Both files are parsed strictly and backed up in memory before writing. If
 *    either write fails, the originals are restored.
 *  - Only the specified `termId` fields and the three redundant term records
 *    change. Chapters, progress, milestones, nodes, graph, chats and events are
 *    byte-for-byte untouched.
 *
 * Usage:
 *   tsx scripts/consolidate-fall-2026.ts --data-dir /tmp/fixture-data
 *   tsx scripts/consolidate-fall-2026.ts --data-dir /tmp/fixture-data --apply
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";

export const ACTIVE_TERM_ID = "term_323ddd54";
export const REDUNDANT_TERM_IDS = ["term_3c0ef19a", "term_1fcd8883", "term_92b0caa0"] as const;
export const COURSE_IDS = ["PHY1262", "MATH1207", "EE2303"] as const;
export const BASELINE_TERM_NAME = "Fall 2026";
export const BASELINE_WINDOW = { startDate: "2026-12-10", endDate: "2027-01-13" } as const;

export interface TermRecord {
	termId: string;
	name: string;
	startDate: string;
	endDate: string;
	dailyBudgetMinutes?: number;
	active: boolean;
}

export interface CourseRecord {
	courseId: string;
	title?: string;
	termId?: string;
	[key: string]: unknown;
}

export interface CurriculumFiles {
	courses: {
		courses: CourseRecord[];
		chapters: Array<Record<string, unknown>>;
		milestones: Array<Record<string, unknown>>;
		deferredNodeIdsByCourse?: Record<string, string[]>;
	};
	terms: { terms: TermRecord[] };
}

export interface ConsolidationPlan {
	status: "apply" | "no-op";
	activeTerm: TermRecord;
	merged: TermRecord;
	repointedCourses: string[];
	removedTermIds: string[];
	courses?: CurriculumFiles["courses"];
	terms?: CurriculumFiles["terms"];
	notes: string[];
}

export class ConsolidationRefused extends Error {
	readonly reasons: string[];

	constructor(reasons: string[]) {
		super(reasons.join("; "));
		this.name = "ConsolidationRefused";
		this.reasons = reasons;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTerm(value: unknown): value is TermRecord {
	if (!isRecord(value)) return false;
	return (
		typeof value.termId === "string" &&
		typeof value.name === "string" &&
		typeof value.startDate === "string" &&
		typeof value.endDate === "string" &&
		typeof value.active === "boolean"
	);
}

export function readJsonFileStrict(file: string): unknown {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		throw new ConsolidationRefused([`Cannot read ${file}`]);
	}
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		throw new ConsolidationRefused([`${file} is not valid JSON`]);
	}
}

export function readCurriculum(dataDir: string): CurriculumFiles {
	const coursesPath = path.join(dataDir, "curriculum", "courses.json");
	const termsPath = path.join(dataDir, "curriculum", "terms.json");
	const coursesRaw = readJsonFileStrict(coursesPath);
	const termsRaw = readJsonFileStrict(termsPath);
	if (!isRecord(coursesRaw) || !Array.isArray(coursesRaw.courses)) {
		throw new ConsolidationRefused([`${coursesPath} has no courses array`]);
	}
	if (!isRecord(termsRaw) || !Array.isArray(termsRaw.terms)) {
		throw new ConsolidationRefused([`${termsPath} has no terms array`]);
	}
	const terms = termsRaw.terms;
	if (!terms.every(isTerm)) {
		throw new ConsolidationRefused([`${termsPath} has a malformed term record`]);
	}
	return {
		courses: {
			courses: coursesRaw.courses as CourseRecord[],
			chapters: Array.isArray(coursesRaw.chapters)
				? (coursesRaw.chapters as Array<Record<string, unknown>>)
				: [],
			milestones: Array.isArray(coursesRaw.milestones)
				? (coursesRaw.milestones as Array<Record<string, unknown>>)
				: [],
			...(isRecord(coursesRaw.deferredNodeIdsByCourse)
				? {
						deferredNodeIdsByCourse:
							coursesRaw.deferredNodeIdsByCourse as Record<string, string[]>,
					}
				: {}),
		},
		terms: { terms },
	};
}

function dateOnly(value: string): string {
	const ms = Date.parse(value);
	if (!Number.isFinite(ms)) return value.slice(0, 10);
	return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Validates the recorded baseline and computes the merge. Every refusal names
 * the reason instead of guessing a resolution.
 */
export function planConsolidation(files: CurriculumFiles): ConsolidationPlan {
	const reasons: string[] = [];
	const terms = files.terms.terms;
	const termsById = new Map(terms.map((term) => [term.termId, term]));

	const active = termsById.get(ACTIVE_TERM_ID);
	if (!active) {
		reasons.push(`Active term ${ACTIVE_TERM_ID} is missing`);
	}
	const actives = terms.filter((term) => term.active);
	if (actives.length !== 1) {
		reasons.push(`Expected exactly one active term, found ${actives.length}`);
	}

	const redundant = REDUNDANT_TERM_IDS.map((termId) => termsById.get(termId)).filter(
		(term): term is TermRecord => Boolean(term),
	);
	const missingRedundant = REDUNDANT_TERM_IDS.filter((termId) => !termsById.has(termId));

	for (const term of [active, ...redundant].filter((t): t is TermRecord => Boolean(t))) {
		if (!term.name.toLowerCase().includes(BASELINE_TERM_NAME.toLowerCase())) {
			reasons.push(`Term ${term.termId} is not a ${BASELINE_TERM_NAME} record (${term.name})`);
		}
	}

	// Any term that shares the baseline name but is not one of the four is an
	// unknown record: refuse rather than merge it or delete it.
	const straySameName = terms.filter(
		(term) =>
			term.name.toLowerCase().includes(BASELINE_TERM_NAME.toLowerCase()) &&
			term.termId !== ACTIVE_TERM_ID &&
			!REDUNDANT_TERM_IDS.includes(term.termId as (typeof REDUNDANT_TERM_IDS)[number]),
	);
	for (const term of straySameName) {
		reasons.push(`Unknown same-name term ${term.termId} exists`);
	}

	const courses = new Map(files.courses.courses.map((course) => [course.courseId, course]));
	const repointedCourses: string[] = [];
	for (const courseId of COURSE_IDS) {
		const course = courses.get(courseId);
		if (!course) {
			reasons.push(`Course ${courseId} is missing`);
			continue;
		}
		if (!course.termId) {
			reasons.push(`Course ${courseId} has no term`);
			continue;
		}
		const term = termsById.get(course.termId);
		if (!term) {
			reasons.push(`Course ${courseId} references missing term ${course.termId}`);
			continue;
		}
		if (term.termId === ACTIVE_TERM_ID) continue;
		if (!REDUNDANT_TERM_IDS.includes(term.termId as (typeof REDUNDANT_TERM_IDS)[number])) {
			reasons.push(`Course ${courseId} references unexpected term ${term.termId}`);
			continue;
		}
		repointedCourses.push(courseId);
	}

	// Any other course still pointing at a redundant term is an unknown
	// reference: do not silently move it.
	for (const course of files.courses.courses) {
		if (COURSE_IDS.includes(course.courseId as (typeof COURSE_IDS)[number])) continue;
		if (
			course.termId &&
			REDUNDANT_TERM_IDS.includes(course.termId as (typeof REDUNDANT_TERM_IDS)[number])
		) {
			reasons.push(`Unexpected course ${course.courseId} references term ${course.termId}`);
		}
	}

	if (active) {
		for (const term of redundant) {
			const activeBudget = active.dailyBudgetMinutes;
			const termBudget = term.dailyBudgetMinutes;
			if (
				typeof activeBudget === "number" &&
				typeof termBudget === "number" &&
				activeBudget !== termBudget
			) {
				reasons.push(
					`Budget conflict: ${term.termId} uses ${termBudget} minutes but the active term uses ${activeBudget}`,
				);
			}
		}
	}

	if (reasons.length > 0) {
		throw new ConsolidationRefused(reasons);
	}

	// Already merged (or the first half already ran).
	const remainingRedundant = REDUNDANT_TERM_IDS.filter((termId) => termsById.has(termId));
	if (remainingRedundant.length === 0 && repointedCourses.length === 0) {
		return {
			status: "no-op",
			activeTerm: active!,
			merged: active!,
			repointedCourses: [],
			removedTermIds: [],
			notes: ["Terms are already consolidated and the three courses already point at the active term."],
		};
	}

	const starts = [active!, ...redundant].map((term) => dateOnly(term.startDate)).sort();
	const ends = [active!, ...redundant].map((term) => dateOnly(term.endDate)).sort();
	const merged: TermRecord = {
		...active!,
		startDate: starts[0]!,
		endDate: ends[ends.length - 1]!,
		active: true,
	};

	const coursesNext = files.courses.courses.map((course) =>
		COURSE_IDS.includes(course.courseId as (typeof COURSE_IDS)[number])
			? { ...course, termId: ACTIVE_TERM_ID }
			: course,
	);
	const termsNext = terms
		.filter(
			(term) =>
				!REDUNDANT_TERM_IDS.includes(term.termId as (typeof REDUNDANT_TERM_IDS)[number]),
		)
		.map((term) => (term.termId === ACTIVE_TERM_ID ? merged : term));

	return {
		status: "apply",
		activeTerm: active!,
		merged,
		repointedCourses,
		removedTermIds: [...remainingRedundant],
		courses: { ...files.courses, courses: coursesNext },
		terms: { terms: termsNext },
		notes: [
			`Merged window ${merged.startDate} → ${merged.endDate} keeps the active budget${
				typeof merged.dailyBudgetMinutes === "number" ? ` (${merged.dailyBudgetMinutes}m)` : ""
			}.`,
		],
	};
}

function stable(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
}

/**
 * Verifies that only the intended fields changed. Anything else means the
 * merge touched data it does not own, and the caller restores the originals.
 */
export function assertOnlyIntendedChanges(
	before: CurriculumFiles,
	after: CurriculumFiles,
): void {
	const problems: string[] = [];

	const beforeCourses = new Map(before.courses.courses.map((course) => [course.courseId, course]));
	for (const course of after.courses.courses) {
		const original = beforeCourses.get(course.courseId);
		if (!original) {
			problems.push(`course ${course.courseId} appeared`);
			continue;
		}
		const expected = COURSE_IDS.includes(course.courseId as (typeof COURSE_IDS)[number])
			? { ...original, termId: ACTIVE_TERM_ID }
			: original;
		if (stable(expected) !== stable(course)) {
			problems.push(`course ${course.courseId} changed beyond its termId`);
		}
		beforeCourses.delete(course.courseId);
	}
	for (const courseId of beforeCourses.keys()) {
		problems.push(`course ${courseId} disappeared`);
	}

	if (stable(before.courses.chapters) !== stable(after.courses.chapters)) {
		problems.push("chapters changed");
	}
	if (stable(before.courses.milestones) !== stable(after.courses.milestones)) {
		problems.push("milestones changed");
	}
	if (
		stable(before.courses.deferredNodeIdsByCourse ?? {}) !==
		stable(after.courses.deferredNodeIdsByCourse ?? {})
	) {
		problems.push("deferred node lists changed");
	}

	const afterTerms = new Map(after.terms.terms.map((term) => [term.termId, term]));
	for (const term of before.terms.terms) {
		if (REDUNDANT_TERM_IDS.includes(term.termId as (typeof REDUNDANT_TERM_IDS)[number])) {
			if (afterTerms.has(term.termId)) problems.push(`term ${term.termId} was not removed`);
			continue;
		}
		const next = afterTerms.get(term.termId);
		if (!next) {
			problems.push(`term ${term.termId} disappeared`);
			continue;
		}
		const expected =
			term.termId === ACTIVE_TERM_ID
				? { ...term, startDate: next.startDate, endDate: next.endDate }
				: term;
		if (stable(expected) !== stable(next)) {
			problems.push(`term ${term.termId} changed beyond its window`);
		}
		afterTerms.delete(term.termId);
	}
	for (const termId of afterTerms.keys()) {
		problems.push(`term ${termId} appeared`);
	}

	if (problems.length > 0) {
		throw new ConsolidationRefused(problems);
	}
}

export interface ApplyResult {
	backupFiles: string[];
}

/**
 * Writes courses.json, verifies it, then writes terms.json. A failure in the
 * second write restores both files from their original bytes.
 */
export function applyConsolidation(
	dataDir: string,
	files: CurriculumFiles,
	plan: ConsolidationPlan,
): ApplyResult {
	if (plan.status !== "apply" || !plan.courses || !plan.terms) {
		throw new Error("Nothing to apply");
	}
	const dir = path.join(dataDir, "curriculum");
	const coursesPath = path.join(dir, "courses.json");
	const termsPath = path.join(dir, "terms.json");
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const coursesBackup = `${coursesPath}.consolidate-fall-2026-${stamp}.bak`;
	const termsBackup = `${termsPath}.consolidate-fall-2026-${stamp}.bak`;

	const originalCourses = fs.readFileSync(coursesPath, "utf8");
	const originalTerms = fs.readFileSync(termsPath, "utf8");
	fs.writeFileSync(coursesBackup, originalCourses);
	fs.writeFileSync(termsBackup, originalTerms);

	const restore = () => {
		writeFileAtomicSync(coursesPath, originalCourses);
		writeFileAtomicSync(termsPath, originalTerms);
	};

	try {
		writeFileAtomicSync(coursesPath, `${JSON.stringify(plan.courses, null, "\t")}\n`);
		const writtenCourses = readCurriculum(dataDir).courses;
		const afterFirst = { courses: writtenCourses, terms: files.terms } as CurriculumFiles;
		if (stable(afterFirst.courses) !== stable(plan.courses)) {
			throw new ConsolidationRefused(["courses.json did not round-trip as written"]);
		}

		writeFileAtomicSync(termsPath, `${JSON.stringify(plan.terms, null, "\t")}\n`);
		const written = readCurriculum(dataDir);
		assertOnlyIntendedChanges(files, written);
		if (stable(written.terms) !== stable(plan.terms)) {
			throw new ConsolidationRefused(["terms.json did not round-trip as written"]);
		}
	} catch (err) {
		restore();
		throw err;
	}

	return { backupFiles: [coursesBackup, termsBackup] };
}

interface CliOptions {
	dataDir: string;
	apply: boolean;
}

export function parseArgs(argv: readonly string[]): CliOptions {
	let dataDir: string | undefined;
	let apply = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--apply") {
			apply = true;
			continue;
		}
		if (arg === "--data-dir") {
			const value = argv[index + 1];
			if (!value || value.startsWith("--")) {
				throw new ConsolidationRefused(["--data-dir needs a directory path"]);
			}
			dataDir = value;
			index += 1;
			continue;
		}
		throw new ConsolidationRefused([`Unknown argument: ${arg}`]);
	}
	if (!dataDir) {
		throw new ConsolidationRefused(["--data-dir is required; nothing is scanned automatically"]);
	}
	const resolved = path.resolve(dataDir);
	if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
		throw new ConsolidationRefused([`${resolved} is not a directory`]);
	}
	return { dataDir: resolved, apply };
}

export function main(argv: readonly string[]): number {
	let options: CliOptions;
	try {
		options = parseArgs(argv);
	} catch (err) {
		const reasons = err instanceof ConsolidationRefused ? err.reasons : [String(err)];
		for (const reason of reasons) console.error(`refused: ${reason}`);
		return 1;
	}

	let files: CurriculumFiles;
	let plan: ConsolidationPlan;
	try {
		files = readCurriculum(options.dataDir);
		plan = planConsolidation(files);
	} catch (err) {
		const reasons = err instanceof ConsolidationRefused ? err.reasons : [String(err)];
		for (const reason of reasons) console.error(`refused: ${reason}`);
		return 1;
	}

	console.log(`data dir: ${options.dataDir}`);
	console.log(
		`active term: ${plan.activeTerm.termId} (${plan.activeTerm.name}) ${dateOnly(plan.activeTerm.startDate)} → ${dateOnly(plan.activeTerm.endDate)}`,
	);
	if (plan.status === "no-op") {
		for (const note of plan.notes) console.log(note);
		console.log("no changes written");
		return 0;
	}
	console.log(
		`merged window: ${plan.merged.startDate} → ${plan.merged.endDate}, budget ${
			typeof plan.merged.dailyBudgetMinutes === "number"
				? `${plan.merged.dailyBudgetMinutes}m`
				: "unchanged/default"
		}`,
	);
	console.log(`re-point courses: ${plan.repointedCourses.join(", ") || "none"}`);
	console.log(`remove terms: ${plan.removedTermIds.join(", ") || "none"}`);
	console.log(
		`chapters preserved: ${files.courses.chapters.length}, milestones preserved: ${files.courses.milestones.length}`,
	);

	if (!options.apply) {
		console.log("dry run: pass --apply to write");
		return 0;
	}

	try {
		const result = applyConsolidation(options.dataDir, files, plan);
		console.log("applied");
		for (const backup of result.backupFiles) console.log(`backup: ${backup}`);
		return 0;
	} catch (err) {
		const reasons = err instanceof ConsolidationRefused ? err.reasons : [String(err)];
		for (const reason of reasons) console.error(`failed: ${reason}`);
		console.error("restored the original files");
		return 1;
	}
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("consolidate-fall-2026.ts") || entry.endsWith("consolidate-fall-2026.js")) {
	process.exit(main(process.argv.slice(2)));
}
