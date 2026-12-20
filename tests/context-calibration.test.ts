/**
 * Phase 1 local whole-request calibration CLI — synthetic-only coverage for
 * shadow `requests.jsonl` records (real observer format): requestId dedup,
 * overlapping groups, old/new estimate errors, explicit unavailable/missing
 * counts, sanitized numeric output, and symlink/size rejection.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { buildCalibrationReport } from "../scripts/context-calibration.ts";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const scriptPath = path.join(repoRoot, "scripts", "context-calibration.ts");
const tsxLoader = fileURLToPath(import.meta.resolve("tsx"));

function baseRecord(overrides: Record<string, any> = {}): Record<string, any> {
	const footprint = {
		totalChars: 400,
		totalEstimatedImageChars: 0,
		totalEstimatedChars: 400,
		totalEstimatedTokens: 120,
		imageCount: 0,
		imageEstimatedChars: 0,
		imageEstimatedTokens: 0,
		unknownRoles: 0,
		unknownContentBlocks: 0,
		unknownSystemBlocks: 0,
		systemChars: 100,
		systemTokens: 25,
		toolsChars: 0,
		toolsTokens: 0,
		historyChars: 100,
		historyTokens: 25,
		currentInputChars: 100,
		currentInputTokens: 25,
		toolResultsChars: 0,
		toolResultsTokens: 0,
		sideChars: 0,
		sideTokens: 0,
		scopeChars: 0,
		scopeTokens: 0,
		evidenceChars: 0,
		evidenceTokens: 0,
		chars_chinese: 0,
		chars_english: 0,
		chars_formula: 0,
		chars_code: 0,
		chars_whitespace: 0,
		chars_other: 0,
		chars_total: 400,
		...overrides.footprint,
	};
	const { footprint: _footprint, ...rest } = overrides;
	return {
		v: 1,
		requestId: "req-secret-1",
		role: "teacher",
		model: "SECRET_MODEL_NAME",
		provider: "SECRET_PROVIDER_NAME",
		channel: "api",
		status: "stop",
		sequence: 1,
		toolCalls: 0,
		usage: {
			inputTokens: 80, outputTokens: 20, cacheReadTokens: 15, cacheWriteTokens: 5,
			cacheWrite1hTokens: null, reasoningTokens: null, imageOutputTokens: null,
			totalTokens: 120, reportedCostTotal: null, reportedCostFromProvider: null,
		},
		usageMissing: false,
		footprint,
		estimatedPromptTokens: 120,
		shadowEstimatedPromptTokens: 120,
		legacyEstimatedPromptTokens: 100,
		actualPromptTokens: 100,
		legacySignedErrorTokens: 0,
		legacySignedRelativeError: 0,
		calibration: {
			signedErrorTokens: 20, absoluteErrorTokens: 20,
			signedRelativeError: 0.2, absoluteRelativeError: 0.2,
			perCategoryMeasured: false, missing: [],
		},
		latencyMs: 5, cpuUserMs: 0, cpuSystemMs: 0, ioRead: 0, ioWrite: 0,
		...rest,
	};
}

function allGroups(overrides: Record<string, any> = {}): Record<string, any> {
	return baseRecord({
		footprint: {
			chars_chinese: 10, chars_english: 20, chars_formula: 5, chars_code: 6,
			imageCount: 1, imageEstimatedChars: 4800, imageEstimatedTokens: 1200,
			toolsTokens: 12, toolsChars: 48,
		},
		...overrides,
	});
}

function runCli(args: string[]) {
	return spawnSync(process.execPath, ["--import", tsxLoader, scriptPath, ...args], {
		cwd: repoRoot,
		env: { PATH: process.env.PATH, NODE_ENV: "test" },
		encoding: "utf8",
		timeout: 30_000,
	});
}

function tempDir(t: { after: (fn: () => void) => void }): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-context-calibration-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("context calibration report over synthetic shadow requests", () => {
	it("dedups requestId, reports overlapping groups and explicit exclusions/missing", () => {
		const lines = [
			allGroups({ requestId: "req-secret-1" }),
			allGroups({ requestId: "req-secret-1", actualPromptTokens: 999 }),
			baseRecord({
				requestId: "req-secret-2",
				legacyEstimatedPromptTokens: 50, shadowEstimatedPromptTokens: 60,
				footprint: { chars_chinese: 10, chars_english: 10 },
			}),
			baseRecord({
				requestId: "req-secret-3",
				legacyEstimatedPromptTokens: 200, shadowEstimatedPromptTokens: 150,
				footprint: { imageCount: 1, toolsTokens: 10, toolsChars: 40 },
			}),
			baseRecord({
				requestId: "req-secret-4",
				legacyEstimatedPromptTokens: null, shadowEstimatedPromptTokens: 90,
				footprint: { chars_formula: 8 },
			}),
			baseRecord({ requestId: "req-secret-5", status: "error", footprint: { chars_chinese: 4 } }),
			baseRecord({
				requestId: "req-secret-6", channel: "acp", status: "uncalibrated",
				calibrationUnavailable: "acp_aggregate_usage", actualPromptTokens: null,
				footprint: { chars_chinese: 4 },
			}),
			baseRecord({
				requestId: "req-secret-7", calibrationUnavailable: "synthetic_reason",
				footprint: { chars_english: 4 },
			}),
			baseRecord({
				requestId: "req-secret-8", usageMissing: true, actualPromptTokens: null,
				footprint: { chars_code: 4 },
			}),
			baseRecord({
				requestId: "req-secret-9",
				calibration: { missing: ["cacheWrite"] },
				footprint: { chars_formula: 4 },
			}),
			"{malformed-json",
			JSON.stringify({ v: 1 }),
			JSON.stringify(baseRecord({ requestId: "req-secret-v2", v: 2 })),
			JSON.stringify((() => { const r = baseRecord({ requestId: "req-secret-nofp" }); delete r.footprint; return r; })()),
			JSON.stringify(baseRecord({ requestId: "req-secret-empty", footprint: { all: 0 } })),
		];
		const text = lines.map((line) => typeof line === "string" ? line : JSON.stringify(line)).join("\n") + "\n";
		const report = buildCalibrationReport(text);

		assert.deepEqual(report.lines, { total: 15, malformedJson: 1, malformedRecord: 1 });
		assert.deepEqual(report.records, {
			deduplicated: 12, duplicates: 1, unsupportedVersion: 1,
			missingFootprint: 1, ungrouped: 1,
		});
		assert.deepEqual(report.excluded, { failed: 1, acp: 1, uncalibrated: 2, usageMissing: 1 });
		assert.equal(report.accounting.perCategoryMeasured, false);
		assert.equal(report.accounting.singleCoefficientPublished, false);
		assert.equal(report.groups.chinese.perCategoryMeasured, false);

		const chinese = report.groups.chinese;
		assert.equal(chinese.samples, 4);
		assert.equal(chinese.measured, 2);
		assert.deepEqual(chinese.unavailable, { failed: 1, acp: 1, uncalibrated: 0, usageMissing: 0 });
		assert.equal(chinese.old.samples, 2);
		assert.equal(chinese.old.missing, 0);
		assert.equal(chinese.old.signedRelativeError, -0.25);
		assert.equal(chinese.old.p50AbsoluteRelativeError, 0);
		assert.equal(chinese.old.p90AbsoluteRelativeError, 0.5);
		assert.equal(chinese.new.samples, 2);
		assert.equal(chinese.new.signedRelativeError, -0.1);
		assert.equal(chinese.new.p50AbsoluteRelativeError, 0.2);
		assert.equal(chinese.new.p90AbsoluteRelativeError, 0.4);

		const english = report.groups.english;
		assert.equal(english.samples, 3);
		assert.equal(english.measured, 2);
		assert.deepEqual(english.unavailable, { failed: 0, acp: 0, uncalibrated: 1, usageMissing: 0 });

		const formula = report.groups.formula;
		assert.equal(formula.samples, 3);
		assert.equal(formula.measured, 2);
		assert.deepEqual(formula.unavailable, { failed: 0, acp: 0, uncalibrated: 1, usageMissing: 0 });
		assert.equal(formula.old.samples, 1);
		assert.equal(formula.old.missing, 1);
		assert.equal(formula.old.signedRelativeError, 0);
		assert.equal(formula.new.samples, 2);
		assert.equal(formula.new.signedRelativeError, 0.05);
		assert.equal(formula.new.p50AbsoluteRelativeError, 0.1);
		assert.equal(formula.new.p90AbsoluteRelativeError, 0.2);

		const code = report.groups.code;
		assert.equal(code.samples, 2);
		assert.equal(code.measured, 1);
		assert.deepEqual(code.unavailable, { failed: 0, acp: 0, uncalibrated: 0, usageMissing: 1 });

		const image = report.groups.image;
		assert.equal(image.samples, 2);
		assert.equal(image.measured, 2);
		assert.equal(image.old.signedRelativeError, 0.5);
		assert.equal(image.old.p90AbsoluteRelativeError, 1);
		assert.equal(image.new.signedRelativeError, 0.35);
		assert.equal(image.new.p50AbsoluteRelativeError, 0.2);
		assert.equal(image.new.p90AbsoluteRelativeError, 0.5);

		const tools = report.groups.tools;
		assert.equal(tools.samples, 2);
		assert.equal(tools.measured, 2);
		assert.equal(tools.old.p90AbsoluteRelativeError, 1);
		assert.equal(tools.new.p90AbsoluteRelativeError, 0.5);

		const serialized = JSON.stringify(report);
		for (const secret of ["SECRET_MODEL_NAME", "SECRET_PROVIDER_NAME", "req-secret", "SECRET_LEARNER_TEXT"]) {
			assert.equal(serialized.includes(secret), false);
		}
	});

	it("prints one sanitized JSON object through the CLI", (t) => {
		const dir = tempDir(t);
		const file = path.join(dir, "requests.jsonl");
		fs.writeFileSync(file, `${JSON.stringify(allGroups({ requestId: "req-cli-secret" }))}\n`);
		const result = runCli(["--source", file]);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		const parsed = JSON.parse(result.stdout);
		assert.equal(parsed.kind, "context-calibration-observation");
		assert.equal(parsed.groups.chinese.new.samples, 1);
		assert.equal(result.stdout.includes("req-cli-secret"), false);
		assert.equal(result.stdout.includes(file), false);
		for (const value of Object.values(parsed.groups.chinese.unavailable)) {
			assert.equal(typeof value, "number");
		}
	});

	it("rejects symlink, oversized, directory and missing sources with fixed error codes", (t) => {
		const dir = tempDir(t);
		const file = path.join(dir, "requests.jsonl");
		fs.writeFileSync(file, `${JSON.stringify(baseRecord())}\n`);
		const link = path.join(dir, "link.jsonl");
		fs.symlinkSync(file, link);
		const symlink = runCli(["--source", link]);
		assert.equal(symlink.status, 1);
		assert.equal(symlink.stdout, "");
		assert.equal(symlink.stderr, "context-calibration: source-symlink\n");

		const tooLarge = runCli(["--source", file, "--max-bytes", "10"]);
		assert.equal(tooLarge.status, 1);
		assert.equal(tooLarge.stdout, "");
		assert.equal(tooLarge.stderr, "context-calibration: source-too-large\n");

		const directory = runCli(["--source", dir]);
		assert.equal(directory.status, 1);
		assert.equal(directory.stderr, "context-calibration: source-not-regular\n");

		const missing = runCli(["--source", path.join(dir, "missing.jsonl")]);
		assert.equal(missing.status, 1);
		assert.equal(missing.stderr, "context-calibration: source-unavailable\n");

		assert.equal(runCli(["--source", file, "--bogus"]).stderr, "context-calibration: unknown-argument\n");
		assert.equal(runCli(["--source", file, "--source", file]).stderr, "context-calibration: duplicate-argument\n");
		assert.equal(runCli([]).stderr, "context-calibration: source-required\n");
	});
});
