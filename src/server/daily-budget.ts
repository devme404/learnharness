/**
 * The learner's explicit daily study budget (B1.2).
 *
 * A budget the learner set for today wins over the term's default until the
 * local date changes; `0` is a real budget (a deliberate rest day). It lives in
 * its own small file so a queue read, a preview or a course refresh can never
 * overwrite it, and it is never written by any read path.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

export const MIN_BUDGET_MINUTES = 0;
export const MAX_BUDGET_MINUTES = 1440;

const BUDGET_FILE = path.join(/* turbopackIgnore: true */ PATHS.data, "learning-budget.json");

export interface ExplicitBudget {
	date: string;
	budgetMinutes: number;
}

/** The machine's local calendar day. An expired budget simply stops applying. */
export function localDateIso(nowMs: number = Date.now()): string {
	const date = new Date(nowMs);
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The stored budget for today, or undefined when none was set or it expired. */
export function readExplicitBudget(nowMs: number = Date.now()): number | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(BUDGET_FILE, "utf-8");
	} catch {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		console.error("[budget] learning-budget.json is not valid JSON; ignoring it");
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	const date = parsed.date;
	const minutes = parsed.budgetMinutes;
	if (typeof date !== "string" || typeof minutes !== "number") return undefined;
	if (!Number.isInteger(minutes) || minutes < MIN_BUDGET_MINUTES || minutes > MAX_BUDGET_MINUTES) {
		return undefined;
	}
	if (date !== localDateIso(nowMs)) return undefined;
	return minutes;
}

/** The stored record including its date, for display (undefined when expired). */
export function readExplicitBudgetRecord(
	nowMs: number = Date.now(),
): ExplicitBudget | undefined {
	const minutes = readExplicitBudget(nowMs);
	if (minutes === undefined) return undefined;
	return { date: localDateIso(nowMs), budgetMinutes: minutes };
}

/**
 * Sets today's explicit budget. This is a deliberate learner action (a deep
 * link or the Today page), never a side effect of reading the queue.
 */
export function writeExplicitBudget(
	budgetMinutes: number,
	nowMs: number = Date.now(),
): ExplicitBudget {
	if (
		!Number.isInteger(budgetMinutes) ||
		budgetMinutes < MIN_BUDGET_MINUTES ||
		budgetMinutes > MAX_BUDGET_MINUTES
	) {
		throw new RangeError(
			`budgetMinutes must be an integer between ${MIN_BUDGET_MINUTES} and ${MAX_BUDGET_MINUTES}`,
		);
	}
	const record: ExplicitBudget = {
		date: localDateIso(nowMs),
		budgetMinutes,
	};
	fs.mkdirSync(path.dirname(BUDGET_FILE), { recursive: true });
	writeFileAtomicSync(BUDGET_FILE, `${JSON.stringify(record, null, "\t")}\n`);
	return record;
}

export function clearExplicitBudget(): void {
	fs.rmSync(BUDGET_FILE, { force: true });
}
