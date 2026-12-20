/**
 * Phase 10 tool-usage replay preparation — synthetic-only coverage.
 * Nothing here reads private data, real chats, credentials or the network.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { ChatRecord } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	ContextToolReplayCliError,
	buildToolReplayReport,
	parseArgs,
} from "../scripts/context-tool-replay.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const scriptPath = path.join(repoRoot, "scripts", "context-tool-replay.ts");
const tsxImport = import.meta.resolve("tsx");

function userMessage(id: string, text: string, timestamp = T0): LhMessage {
	return { id, role: "user", content: text, timestamp } as unknown as LhMessage;
}

function assistantMessage(
	id: string,
	blocks: unknown[],
	timestamp = T0,
): LhMessage {
	return {
		id,
		role: "assistant",
		content: blocks,
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp,
	} as unknown as LhMessage;
}

function toolResult(
	id: string,
	toolName: string,
	toolCallId: string | undefined,
	text: string,
	isError = false,
	timestamp = T0,
): LhMessage {
	return {
		id,
		role: "toolResult",
		toolName,
		...(toolCallId !== undefined ? { toolCallId } : {}),
		content: [{ type: "text", text }],
		details: {},
		isError,
		timestamp,
	} as unknown as LhMessage;
}

function compactionMessage(id: string, firstKeptMessageId: string, timestamp = T0): LhMessage {
	return {
		id,
		role: "custom",
		customType: "compaction",
		display: true,
		content: "SECRET_SUMMARY_BODY",
		details: { firstKeptMessageId, tokensBefore: 1, at: iso(timestamp) },
		timestamp,
	} as unknown as LhMessage;
}

function record(id: string, messages: LhMessage[]): ChatRecord {
	return {
		id,
		title: "SECRET_TITLE_SHOULD_NOT_LEAK",
		createdAt: iso(T0),
		updatedAt: iso(T0 + 10_000),
		version: 3,
		kind: "teach",
		messages,
	};
}

function toolCall(id: string | undefined, name: string, args: unknown) {
	return {
		type: "toolCall",
		...(id !== undefined ? { id } : {}),
		name,
		arguments: args,
	};
}

function runCli(args: string[], cwd: string, isolatedRoot: string) {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		HOME: isolatedRoot,
		USERPROFILE: isolatedRoot,
		LH_DATA_DIR: path.join(isolatedRoot, "data"),
		LH_AUTH_FILE: path.join(isolatedRoot, "auth.json"),
		XDG_DATA_HOME: path.join(isolatedRoot, "xdg-data"),
	};
	return spawnSync(process.execPath, ["--import", tsxImport, scriptPath, ...args], {
		cwd,
		env,
		encoding: "utf8",
		timeout: 30_000,
	});
}

function snapshotDir(dir: string): string[] {
	return fs.readdirSync(dir).sort().map((name) => {
		const full = path.join(dir, name);
		const info = fs.lstatSync(full);
		if (info.isSymbolicLink()) return `link:${name}:${fs.readlinkSync(full)}`;
		return `file:${name}:${info.size}:${info.mtimeMs}:${fs.readFileSync(full, "utf8")}`;
	});
}

describe("context-tool-replay CLI arguments", () => {
	it("parses explicit read-only source options and fixed errors", () => {
		assert.deepEqual(parseArgs(["--help"]), { mode: "help" });
		assert.deepEqual(parseArgs(["-h"]), { mode: "help" });
		assert.deepEqual(parseArgs(["--source", "chats", "--max-files=3", "--max-bytes", "99"]), {
			mode: "replay",
			source: "chats",
			maxFiles: 3,
			maxBytes: 99,
		});
		const code = (argv: string[], expected: string) => assert.throws(
			() => parseArgs(argv),
			(error: unknown) => error instanceof ContextToolReplayCliError && error.code === expected,
		);
		code([], "source-required");
		code(["--source"], "missing-value");
		code(["--source", "a", "--source", "b"], "duplicate-argument");
		code(["--source", "a", "--bogus", "x"], "unknown-argument");
		code(["--source", "a", "--max-files", "0"], "invalid-integer");
		code(["--source", "a", "--max-bytes", "1.5"], "invalid-integer");
	});
});

describe("context-tool-replay aggregate report", () => {
	it("tracks ordered call/result states, argument errors, lengths and simulated recycling upper bound", () => {
		const bigPayload = `${"stable read payload line = 42\n"}`.repeat(120);
		const report = buildToolReplayReport([
			record("secret_chat_id", [
				userMessage("m0", "SECRET_USER_BODY"),
				assistantMessage("m1", [
					toolCall("q1", "quiz", {
						question: "SECRET_QUESTION",
						options: [
							{ label: "A", value: "a" },
							{ label: "B", value: "b" },
						],
						explanation: "SECRET_EXPLANATION",
						correctAnswer: "a",
						type: "check",
					}),
					toolCall("c1", "conclude", {
						outcome: "solved",
						rung: null,
						missClass: null,
						retest: false,
					}),
					toolCall("r1", "read", { path: "SECRET_PATH_A" }),
				]),
				toolResult("res_q1", "quiz", "q1", "SECRET_QUIZ_RESULT", false),
				assistantMessage("m2", [
					toolCall("rdup1", "read", { path: "SECRET_PATH_B" }),
					toolCall("rdup2", "read", { path: "SECRET_PATH_C" }),
				]),
				toolResult("res_rdup1", "read", "rdup1", bigPayload, false),
				toolResult("res_rdup2", "read", "rdup2", bigPayload, false),
				toolResult("res_c1", "conclude", "c1", "SECRET_ERROR_DETAIL", true),
				toolResult("res_orphan", "quiz", "never_called", "SECRET_ORPHAN", false),
			]),
		]);

		assert.equal(report.kind, "phase10-context-tool-replay");
		assert.equal(report.qualityConclusion, "not-established");
		assert.equal(report.failureRateUse, "observational-only-not-version-quality");
		assert.equal(report.pressure, "simulated-tight-capacity-upper-bound-not-online-savings");
		assert.equal(report.records.read, 1);
		assert.equal(report.records.withTargetCalls, 1);
		assert.equal(report.records.withTargetResults, 1);
		assert.equal(report.messages.total, 8);
		assert.equal(report.messages.prefixChecks, 5);

		// quiz: one matched success + one result whose id never had a prior call
		assert.equal(report.tools.quiz.calls, 1);
		assert.equal(report.tools.quiz.results, 2);
		assert.equal(report.tools.quiz.matched, 1);
		assert.equal(report.tools.quiz.success, 1);
		assert.equal(report.tools.quiz.unmatchedResults, 1);
		assert.equal(report.tools.quiz.pending, 0);
		// conclude: missing verdict is observable; result is a failure, call matched
		assert.equal(report.tools.conclude.calls, 1);
		assert.equal(report.tools.conclude.results, 1);
		assert.equal(report.tools.conclude.failure, 1);
		assert.equal(report.tools.conclude.missingIdResults, 0);
		assert.equal(report.tools.conclude.argumentMissingRequired, 1);
		// read: rdup1/rdup2 matched, r1 remains pending
		assert.equal(report.tools.read.calls, 3);
		assert.equal(report.tools.read.results, 2);
		assert.equal(report.tools.read.success, 2);
		assert.equal(report.tools.read.pending, 1);
		assert.equal(report.tools.read.unmatchedResults, 0);
		assert.equal(report.arguments.calls, 5);
		assert.equal(report.arguments.invalidObject, 0);
		assert.equal(report.arguments.missingRequired, 1);
		assert.equal(report.arguments.valid, 4);

		assert.ok(report.messageBody.totalChars > 0);
		assert.equal(
			report.messageBody.totalChars,
			report.messageBody.userChars + report.messageBody.assistantChars +
				report.messageBody.toolResultChars + report.messageBody.otherChars,
		);
		assert.ok(report.messageBody.targetCallArgumentChars > 0);
		assert.ok(report.messageBody.targetResultTextChars >= bigPayload.length * 2);

		assert.equal(report.recycling.prefixChecks, 5);
		assert.equal(report.recycling.recycledOccurrences, 1);
		assert.equal(report.recycling.recycledOriginalChars, bigPayload.length);
		assert.ok(report.recycling.projectedReferenceChars > 0);
		assert.equal(
			report.recycling.upperBoundSavedChars,
			report.recycling.recycledOriginalChars - report.recycling.projectedReferenceChars,
		);
		assert.ok(report.recycling.upperBoundSavedChars > 0);
		assert.equal(report.recycling.verification.failed, 0);
		assert.ok(report.recycling.verification.verified >= 1);
		assert.equal(report.recycling.compactionBoundary.failures, 0);

		const serialized = JSON.stringify(report);
		for (const secret of [
			"SECRET_USER_BODY",
			"SECRET_QUESTION",
			"SECRET_EXPLANATION",
			"SECRET_PATH_A",
			"SECRET_PATH_B",
			"SECRET_PATH_C",
			"SECRET_QUIZ_RESULT",
			"SECRET_ERROR_DETAIL",
			"SECRET_ORPHAN",
			"SECRET_TITLE_SHOULD_NOT_LEAK",
			"secret_chat_id",
			"q1",
			"c1",
			"rdup1",
			"never_called",
		]) {
			assert.equal(serialized.includes(secret), false, `must not leak ${secret}`);
		}
	});

	it("categorizes observable argument errors without guessing", () => {
		const report = buildToolReplayReport([
			record("chat_args", [
				assistantMessage("a1", [
					toolCall("q_bad_object", "quiz", "not-an-object"),
					toolCall("q_bad_type", "quiz", {
						question: 1,
						options: [],
						explanation: "x",
						correctAnswer: "a",
					}),
					toolCall("c_bad_value", "conclude", {
						outcome: "not-an-outcome",
						verdict: "v",
						rung: null,
						missClass: null,
						retest: true,
					}),
					toolCall("r_missing", "read", { offset: 1 }),
					toolCall("r_bad_value", "read", { path: " " }),
				]),
			]),
		]);
		assert.equal(report.arguments.calls, 5);
		assert.equal(report.arguments.valid, 0);
		assert.equal(report.arguments.invalidObject, 1);
		assert.equal(report.arguments.invalidType, 1);
		assert.equal(report.arguments.invalidValue, 2);
		assert.equal(report.arguments.missingRequired, 1);
		assert.equal(report.tools.quiz.argumentInvalidObject, 1);
		assert.equal(report.tools.quiz.argumentInvalidType, 1);
		assert.equal(report.tools.conclude.argumentInvalidValue, 1);
		assert.equal(report.tools.read.argumentMissingRequired, 1);
		assert.equal(report.tools.read.argumentInvalidValue, 1);
		assert.equal(report.tools.quiz.pending, 2);
		assert.equal(report.tools.conclude.pending, 1);
		assert.equal(report.tools.read.pending, 2);
	});

	it("never fabricates a call/result match when ids are missing or do not match", () => {
		const report = buildToolReplayReport([
			record("chat_ids", [
				assistantMessage("a1", [toolCall(undefined, "read", { path: "x" })]),
				toolResult("r1", "read", undefined, "SECRET_RESULT_ONE", false),
				assistantMessage("a2", [toolCall("known", "read", { path: "y" })]),
				toolResult("r2", "read", "other", "SECRET_RESULT_TWO", true),
			]),
		]);
		assert.equal(report.tools.read.calls, 2);
		assert.equal(report.tools.read.results, 2);
		assert.equal(report.tools.read.matched, 0);
		assert.equal(report.tools.read.success, 0);
		assert.equal(report.tools.read.failure, 0);
		assert.equal(report.tools.read.pending, 2);
		assert.equal(report.tools.read.unmatchedResults, 2);
		assert.equal(report.tools.read.missingIdCalls, 1);
		assert.equal(report.tools.read.missingIdResults, 1);
		assert.equal(report.recycling.recycledOccurrences, 0);
	});

	it("preserves active compaction visibility boundaries and falls back on corrupt cuts", () => {
		const bigPayload = `${"compaction boundary payload\n"}`.repeat(100);
		const valid = buildToolReplayReport([
			record("chat_compact", [
				assistantMessage("a1", [toolCall("old_call", "read", { path: "x" })]),
				toolResult("old_res", "read", "old_call", bigPayload, false),
				userMessage("kept_msg", "SECRET_KEPT_BODY"),
				compactionMessage("compact", "kept_msg"),
				assistantMessage("a2", [toolCall("new_call", "read", { path: "y" })]),
				toolResult("new_res", "read", "new_call", bigPayload, false),
			]),
		]);
		assert.equal(valid.messages.compactionMarkers, 1);
		assert.ok(valid.recycling.compactionBoundary.prefixChecksWithBoundary >= 1);
		assert.equal(valid.recycling.compactionBoundary.failures, 0);
		assert.equal(valid.recycling.recycledOccurrences, 0, "hidden pre-cut duplicate is not recycled");
		assert.equal(valid.recycling.verification.failed, 0);

		const corrupt = buildToolReplayReport([
			record("chat_corrupt_cut", [
				assistantMessage("a1", [toolCall("old_call", "read", { path: "x" })]),
				toolResult("old_res", "read", "old_call", bigPayload, false),
				compactionMessage("compact", "missing_kept_id"),
				assistantMessage("a2", [toolCall("new_call", "read", { path: "y" })]),
				toolResult("new_res", "read", "new_call", bigPayload, false),
			]),
		]);
		assert.ok(corrupt.recycling.fallbackVisibilityUncertain >= 1);
		assert.equal(corrupt.recycling.recycledOccurrences, 0);
		assert.equal(corrupt.recycling.compactionBoundary.failures, 0);
	});
});

describe("context-tool-replay historical schema separation and projection safety", () => {
	it("keeps historical conclude results separate from current-schema field differences", () => {
		const report = buildToolReplayReport([
			record("chat_conclude_history", [
				assistantMessage("a1", [
					// Historical call shape missing fields required by today's schema.
					toolCall("old", "conclude", { outcome: "solved", verdict: "ok" }),
					toolCall("current", "conclude", {
						outcome: "solvedWithHints",
						verdict: "ok",
						rung: "R1",
						missClass: null,
						retest: true,
					}),
				]),
				toolResult("r_old", "conclude", "old", "SECRET_OLD_ACK", false),
				toolResult("r_current", "conclude", "current", "SECRET_CURRENT_ACK", false),
			]),
		]);
		assert.equal(report.tools.conclude.calls, 2);
		assert.equal(report.tools.conclude.matched, 2);
		assert.equal(report.tools.conclude.success, 2, "historical results stay authoritative");
		assert.equal(report.tools.conclude.failure, 0, "schema drift is not an invocation failure");
		assert.equal(report.tools.conclude.argumentMissingRequired, 1);
		assert.equal(report.arguments.missingRequired, 1);
		assert.equal(report.arguments.valid, 1);
	});

	it("falls back safely on duplicate identifiers in real prefix projections", () => {
		const bigPayload = `${"duplicate id projection payload\n"}`.repeat(100);
		const report = buildToolReplayReport([
			record("dup_message_id", [
				assistantMessage("m1", [toolCall("call_1", "read", { path: "SECRET_A" })]),
				toolResult("same", "read", "call_1", bigPayload, false),
				assistantMessage("m2", [toolCall("call_2", "read", { path: "SECRET_B" })]),
				toolResult("same", "read", "call_2", bigPayload, false),
			]),
			record("dup_call_id", [
				assistantMessage("m3", [toolCall("dup", "read", { path: "SECRET_C" })]),
				toolResult("r1", "read", "dup", bigPayload, false),
				assistantMessage("m4", [toolCall("dup", "read", { path: "SECRET_D" })]),
				toolResult("r2", "read", "dup", bigPayload, false),
			]),
		]);
		assert.equal(report.recycling.recycledPrefixChecks, 0);
		assert.ok(report.recycling.fallbackPrefixChecks >= 2);
		assert.equal(report.recycling.fallbackPrefixChecks, report.recycling.fallbackOther);
		assert.equal(report.recycling.fallbackVisibilityUncertain, 0);
		assert.equal(report.recycling.recycledOccurrences, 0);
		assert.equal(report.recycling.upperBoundSavedChars, 0);
		assert.equal(report.recycling.verification.failed, 0);
		assert.equal(JSON.stringify(report).includes("SECRET_"), false);
	});
});

describe("context-tool-replay sanitized read-only CLI", () => {
	it("reads only the explicit source, emits fixed aggregate JSON, and never writes", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-tool-replay-"));
		try {
			const sourceDir = path.join(root, "chats");
			const isolatedRoot = path.join(root, "isolated");
			fs.mkdirSync(sourceDir);
			fs.mkdirSync(isolatedRoot);
			const outsideSecret = path.join(root, "outside-secret.json");
			fs.writeFileSync(outsideSecret, '{"SECRET":"OUTSIDE_LINK_CONTENT"}');
			fs.symlinkSync(outsideSecret, path.join(sourceDir, "linked.json"));
			fs.writeFileSync(path.join(sourceDir, "ignored.txt"), "SECRET_IGNORED_TEXT");
			fs.writeFileSync(path.join(sourceDir, "malformed.json"), "{SECRET_BROKEN_JSON");
			const secretRecord = record("cli_secret_chat_id", [
				userMessage("cli_m0", "SECRET_CLI_BODY"),
				assistantMessage("cli_m1", [toolCall("cli_call_1", "read", { path: "SECRET_CLI_PATH" })]),
				toolResult("cli_r1", "read", "cli_call_1", "SECRET_CLI_RESULT", false),
			]);
			fs.writeFileSync(path.join(sourceDir, "chat.json"), JSON.stringify(secretRecord));
			const before = snapshotDir(sourceDir);

			const result = runCli(["--source", sourceDir], root, isolatedRoot);
			assert.equal(result.status, 0, result.stderr);
			const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
			assert.equal(parsed.kind, "phase10-context-tool-replay");
			const source = parsed.source as Record<string, unknown>;
			const skipped = source.skipped as Record<string, number>;
			assert.equal(source.filesRead, 1);
			assert.equal(source.ignoredNonJson, 1);
			assert.equal(skipped.symlink, 1);
			assert.equal(skipped.malformedJson, 1);
			assert.deepEqual(snapshotDir(sourceDir), before);
			const combined = `${result.stdout}\n${result.stderr}`;
			for (const secret of [
				"SECRET_CLI_BODY",
				"SECRET_CLI_PATH",
				"SECRET_CLI_RESULT",
				"cli_secret_chat_id",
				"SECRET_OUTSIDE_LINK_CONTENT",
				"SECRET_BROKEN_JSON",
				sourceDir,
				root,
			]) {
				assert.equal(combined.includes(secret), false, `must not leak ${secret}`);
			}

			const help = runCli(["--help"], root, isolatedRoot);
			assert.equal(help.status, 0);
			assert.match(help.stdout, /context-tool-replay\.ts/);

			const missing = runCli(["--source", path.join(root, "missing-dir")], root, isolatedRoot);
			assert.equal(missing.status, 1);
			assert.match(missing.stderr, /context-tool-replay: source-unavailable/);
			assert.equal(missing.stderr.includes(root), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
