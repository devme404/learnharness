/** Phase 1 local whole-request calibration CLI — read-only shadow `requests.jsonl`.
 * Prints numbers/fixed enums only (no content/ids/paths/names/hashes). Groups may
 * overlap; per-category actual tokens are unmeasured. Failed/ACP/uncalibrated
 * samples and incomplete usage are excluded. No network/model/data-dir access. */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const GROUPS = ["chinese", "english", "formula", "code", "image", "tools"] as const;
type Group = (typeof GROUPS)[number];
const EXCLUDED = ["failed", "acp", "uncalibrated", "usageMissing"] as const;
type Exclusion = (typeof EXCLUDED)[number];
const ELIGIBLE_STATUSES = new Set(["stop", "toolUse", "length"]);
export const HELP_TEXT = "Usage:\n  tsx scripts/context-calibration.ts --source <requests.jsonl> [--max-bytes <n>]\n";
export type CalibrationCliErrorCode =
	| "unknown-argument" | "duplicate-argument" | "missing-value" | "invalid-integer"
	| "source-required" | "source-unavailable" | "source-symlink" | "source-not-regular"
	| "source-too-large" | "source-read-failed";
export class ContextCalibrationCliError extends Error {
	readonly code: CalibrationCliErrorCode;
	constructor(code: CalibrationCliErrorCode) {
		super(code); this.name = "ContextCalibrationCliError"; this.code = code;
	}
}
export interface ParsedCalibrationArgs { mode: "calibration"; source: string; maxBytes: number; }
function positiveInt(raw: string): number {
	if (!/^[1-9][0-9]*$/.test(raw)) throw new ContextCalibrationCliError("invalid-integer");
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1) throw new ContextCalibrationCliError("invalid-integer");
	return value;
}
export function parseArgs(argv: readonly string[]): ParsedCalibrationArgs | { mode: "help" } {
	const args = [...argv];
	if (args.length === 0) throw new ContextCalibrationCliError("source-required");
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return { mode: "help" };
	const values = new Map<string, string>();
	const known = new Set(["--source", "--max-bytes"]);
	while (args.length > 0) {
		const token = args.shift()!;
		if (token === "--help" || token === "-h") return { mode: "help" };
		let flag = token, value: string | undefined;
		const equals = token.indexOf("=");
		if (equals > 0) { flag = token.slice(0, equals); value = token.slice(equals + 1); }
		if (!known.has(flag)) throw new ContextCalibrationCliError("unknown-argument");
		if (values.has(flag)) throw new ContextCalibrationCliError("duplicate-argument");
		if (value === undefined) value = args.shift();
		if (value === undefined || value.length === 0) throw new ContextCalibrationCliError("missing-value");
		values.set(flag, value);
	}
	const source = values.get("--source");
	if (!source) throw new ContextCalibrationCliError("source-required");
	const maxBytes = values.has("--max-bytes")
		? positiveInt(values.get("--max-bytes")!) : DEFAULT_MAX_BYTES;
	return { mode: "calibration", source, maxBytes };
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const finiteNonNegative = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function readSource(source: string, maxBytes: number): string {
	let info: fs.Stats;
	try { info = fs.lstatSync(source); }
	catch { throw new ContextCalibrationCliError("source-unavailable"); }
	if (info.isSymbolicLink()) throw new ContextCalibrationCliError("source-symlink");
	if (!info.isFile()) throw new ContextCalibrationCliError("source-not-regular");
	const constants = fs.constants;
	let fd: number;
	try {
		fd = fs.openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ELOOP") throw new ContextCalibrationCliError("source-symlink");
		throw new ContextCalibrationCliError("source-read-failed");
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) throw new ContextCalibrationCliError("source-not-regular");
		if (stat.size > maxBytes) throw new ContextCalibrationCliError("source-too-large");
		const buffer = Buffer.allocUnsafe(stat.size);
		let offset = 0;
		while (offset < stat.size) {
			const bytesRead = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		if (offset !== stat.size) throw new ContextCalibrationCliError("source-read-failed");
		return buffer.toString("utf8");
	} finally { fs.closeSync(fd); }
}

function groupsFor(footprint: unknown): Group[] | null {
	if (!isRecord(footprint)) return null;
	const keys = ["chars_chinese", "chars_english", "chars_formula", "chars_code",
		"imageCount", "toolsTokens", "toolsChars"] as const;
	const values = keys.map((key) => finiteNonNegative(footprint[key]));
	if (values.some((value) => value === null)) return null;
	const [chinese, english, formula, code, imageCount, toolsTokens, toolsChars] = values as [number, number, number, number, number, number, number];
	const flags = [chinese > 0, english > 0, formula > 0, code > 0, imageCount > 0, toolsTokens > 0 || toolsChars > 0];
	return GROUPS.filter((_, index) => flags[index]);
}
function exclusionReason(record: Record<string, unknown>): Exclusion | null {
	if (record.channel === "acp") return "acp";
	if (record.status === "uncalibrated") return "uncalibrated";
	if (typeof record.status !== "string" || !ELIGIBLE_STATUSES.has(record.status)) return "failed";
	if (typeof record.calibrationUnavailable === "string" && record.calibrationUnavailable.length > 0) return "uncalibrated";
	const calibration = record.calibration;
	if (isRecord(calibration) && Array.isArray(calibration.missing) && calibration.missing.length > 0) return "uncalibrated";
	if (record.usageMissing === true) return "usageMissing";
	const actual = finiteNonNegative(record.actualPromptTokens);
	return actual === null || actual <= 0 ? "usageMissing" : null;
}
interface EstimatorAccum { samples: number; missing: number; estimated: number; actual: number; absErrors: number[]; }
interface GroupAccum {
	samples: number; measured: number; unavailable: Record<Exclusion, number>;
	old: EstimatorAccum; new: EstimatorAccum;
}
const emptyEstimator = (): EstimatorAccum => ({ samples: 0, missing: 0, estimated: 0, actual: 0, absErrors: [] });
const emptyGroup = (): GroupAccum => ({
	samples: 0, measured: 0, unavailable: { failed: 0, acp: 0, uncalibrated: 0, usageMissing: 0 },
	old: emptyEstimator(), new: emptyEstimator(),
});
function addEstimate(acc: EstimatorAccum, estimate: number | null, actual: number): void {
	if (estimate === null) { acc.missing += 1; return; }
	const error = Math.abs(estimate - actual) / actual;
	if (!Number.isFinite(error)) { acc.missing += 1; return; }
	acc.samples += 1; acc.estimated += estimate; acc.actual += actual; acc.absErrors.push(error);
}
function percentile(sorted: readonly number[], p: number): number | null {
	if (sorted.length === 0) return null;
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}
function finalizeEstimator(acc: EstimatorAccum) {
	const sorted = [...acc.absErrors].sort((a, b) => a - b);
	const signed = acc.samples > 0 && acc.actual > 0 ? (acc.estimated - acc.actual) / acc.actual : null;
	return {
		samples: acc.samples, missing: acc.missing,
		estimatedPromptTokens: acc.samples > 0 ? acc.estimated : null,
		actualPromptTokens: acc.samples > 0 ? acc.actual : null,
		signedRelativeError: signed, absoluteRelativeError: signed === null ? null : Math.abs(signed),
		p50AbsoluteRelativeError: percentile(sorted, 0.5), p90AbsoluteRelativeError: percentile(sorted, 0.9),
	};
}
function finalizeGroup(entry: GroupAccum) {
	return {
		samples: entry.samples, measured: entry.measured, unavailable: { ...entry.unavailable },
		old: finalizeEstimator(entry.old), new: finalizeEstimator(entry.new), perCategoryMeasured: false as const,
	};
}
export function buildCalibrationReport(text: string) {
	const seen = new Set<string>();
	const groups = new Map<Group, GroupAccum>(GROUPS.map((group) => [group, emptyGroup()]));
	const lines = { total: 0, malformedJson: 0, malformedRecord: 0 };
	const records = { deduplicated: 0, duplicates: 0, unsupportedVersion: 0, missingFootprint: 0, ungrouped: 0 };
	const excluded: Record<Exclusion, number> = { failed: 0, acp: 0, uncalibrated: 0, usageMissing: 0 };
	for (const rawLine of text.split(/\r?\n/)) {
		if (rawLine.trim().length === 0) continue;
		lines.total += 1;
		let parsed: unknown;
		try { parsed = JSON.parse(rawLine) as unknown; }
		catch { lines.malformedJson += 1; continue; }
		if (!isRecord(parsed) || typeof parsed.requestId !== "string" || parsed.requestId.trim().length === 0) {
			lines.malformedRecord += 1; continue;
		}
		if (seen.has(parsed.requestId)) { records.duplicates += 1; continue; }
		seen.add(parsed.requestId); records.deduplicated += 1;
		if (parsed.v !== 1) { records.unsupportedVersion += 1; continue; }
		const recordGroups = groupsFor(parsed.footprint);
		if (recordGroups === null) { records.missingFootprint += 1; continue; }
		if (recordGroups.length === 0) { records.ungrouped += 1; continue; }
		const reason = exclusionReason(parsed);
		if (reason !== null) excluded[reason] += 1;
		const actual = finiteNonNegative(parsed.actualPromptTokens);
		const oldEstimate = finiteNonNegative(parsed.legacyEstimatedPromptTokens);
		const newEstimate = finiteNonNegative(parsed.shadowEstimatedPromptTokens ?? parsed.estimatedPromptTokens);
		for (const group of recordGroups) {
			const entry = groups.get(group)!;
			entry.samples += 1;
			if (reason !== null) { entry.unavailable[reason] += 1; continue; }
			if (actual === null || actual <= 0) continue;
			entry.measured += 1;
			addEstimate(entry.old, oldEstimate, actual);
			addEstimate(entry.new, newEstimate, actual);
		}
	}
	const groupOutput = {} as Record<Group, ReturnType<typeof finalizeGroup>>;
	for (const group of GROUPS) groupOutput[group] = finalizeGroup(groups.get(group)!);
	return {
		kind: "context-calibration-observation", version: 1, lines, records, excluded, groups: groupOutput,
		accounting: {
			wholeRequestOnly: true, groupsMayOverlap: true,
			perCategoryMeasured: false, singleCoefficientPublished: false,
		},
		limitations: [
			"whole-request-total-only", "per-category-actual-tokens-unmeasured",
			"groups-may-overlap", "not-a-provider-invoice",
		],
	};
}
export function main(argv: readonly string[]): number {
	try {
		const parsed = parseArgs(argv);
		if (parsed.mode === "help") { process.stdout.write(HELP_TEXT); return 0; }
		const text = readSource(parsed.source, parsed.maxBytes);
		process.stdout.write(`${JSON.stringify(buildCalibrationReport(text), null, 2)}\n`);
		return 0;
	} catch (error) {
		const code = error instanceof ContextCalibrationCliError ? error.code : "unexpected-error";
		process.stderr.write(`context-calibration: ${code}\n`);
		return 1;
	}
}
const invokedAsCli = process.argv[1] != null &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsCli) process.exitCode = main(process.argv.slice(2));
