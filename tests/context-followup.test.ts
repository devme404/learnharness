/**
 * Phase 0 context-followup CLI and summary — synthetic-only coverage for the
 * explicit read-only chats directory + events.jsonl entry, reused follow-up
 * baseline, sanitized 24h/7d recurrence output, symlink/size rejection and
 * fixed path-free error codes.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ChatRecord, EpistemicEvent } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	ContextFollowupCliError,
	buildContextFollowupReport,
	parseArgs,
	readEventLedger,
} from "../scripts/context-followup.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");
const SECOND = 1000;
const DAY = 24 * 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const scriptPath = path.join(repoRoot, "scripts", "context-followup.ts");
const tsxImport = import.meta.resolve("tsx");

type FixtureEvent = EpistemicEvent & {
	provider?: string;
	model?: string;
	role?: "teacher" | "examiner";
};

const baseAssistantUsage: AssistantMessage["usage"] = {
	input: 100,
	output: 20,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 120,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function userMessage(
	id: string,
	timestamp: number,
	content: string,
): LhMessage {
	return {
		id,
		role: "user",
		content,
		timestamp,
	} as unknown as LhMessage;
}

function assistantMessage(
	id: string,
	timestamp: number,
	content: AssistantMessage["content"],
	extra: Partial<AssistantMessage> = {},
): LhMessage {
	return {
		id,
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "provider_secret_value",
		model: "model_secret_value",
		usage: baseAssistantUsage,
		stopReason: content.some((block) => block.type === "toolCall")
			? "toolUse"
			: "stop",
		timestamp,
		...extra,
	} as unknown as LhMessage;
}

const COURSE = "course_secret_baseline";
const NODE = "node_secret_target";
const PROVIDER = "provider_secret_value";
const MODEL = "model_secret_value";

function baselineQuizChat(): ChatRecord {
	return {
		id: "chat_secret_base",
		title: "SECRET_TITLE_TEXT",
		createdAt: iso(T0 - SECOND),
		updatedAt: iso(T0 + SECOND),
		version: 3,
		kind: "teach",
		learningContext: { courseId: COURSE, targetNodeIds: [NODE] },
		messages: [
			userMessage("m_secret_user", T0 - SECOND, "SECRET_USER_TEXT"),
			assistantMessage(
				"m_secret_assistant",
				T0,
				[
					{
						type: "toolCall",
						id: "call_secret_base",
						name: "quiz",
						arguments: {
							type: "check",
							nodeId: NODE,
							question: "SECRET_QUIZ_QUESTION",
							options: [
								{ label: "Right", value: "right" },
								{ label: "Wrong", value: "wrong" },
							],
							correctAnswer: "right",
							explanation: "SECRET_EXPLANATION",
						},
					},
				],
				{ provider: PROVIDER, model: MODEL },
			),
			{
				id: "m_secret_answer",
				role: "toolResult",
				toolCallId: "call_secret_base",
				toolName: "quiz",
				content: [],
				details: {
					kind: "quiz",
					tool: "quiz",
					questionType: "check",
					questionText: "SECRET_QUIZ_QUESTION",
					dontKnow: false,
					options: [],
					answers: [{ index: 2, label: "Wrong", value: "wrong" }],
					correct: false,
					confidence: 90,
					answeredAt: iso(T0 + SECOND),
				},
				isError: false,
				timestamp: T0 + SECOND,
			} as unknown as LhMessage,
		],
	};
}

function followUpEvents(): FixtureEvent[] {
	const common = {
		courseId: COURSE,
		nodeId: NODE,
		sourceKind: "teach_check" as const,
		tierEvaluated: 1 as const,
		directAttempt: true,
		hintRung: 0 as const,
		provider: PROVIDER,
		model: MODEL,
		role: "teacher" as const,
	};
	return [
		{
			...common,
			eventId: "chat_secret_base:call_secret_base:node_secret_target",
			timestamp: iso(T0 + SECOND),
			status: "failed",
			confidence: 0.9,
		},
		{
			...common,
			eventId: "chat_secret_retry_fail:call_retry_fail:node_secret_target",
			timestamp: iso(T0 + 2 * DAY),
			status: "failed",
			confidence: 0.3,
		},
		{
			...common,
			eventId: "chat_secret_retry_pass:call_retry_pass:node_secret_target",
			timestamp: iso(T0 + 8 * DAY),
			status: "demonstrated",
			confidence: 0.8,
		},
	];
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
	return spawnSync(
		process.execPath,
		["--import", tsxImport, scriptPath, ...args],
		{
			cwd,
			env,
			encoding: "utf8",
			timeout: 30_000,
		},
	);
}

function snapshotDir(dir: string): string[] {
	const out: string[] = [];
	for (const name of fs.readdirSync(dir).sort()) {
		const full = path.join(dir, name);
		const info = fs.lstatSync(full);
		if (info.isSymbolicLink()) {
			out.push(`link:${name}:${fs.readlinkSync(full)}`);
		} else if (info.isFile()) {
			out.push(
				`file:${name}:${info.size}:${info.mtimeMs}:${fs.readFileSync(full, "utf8")}`,
			);
		} else {
			out.push(`other:${name}:${info.mode}`);
		}
	}
	return out;
}

describe("context-followup summary", () => {
	it("reuses the model-effectiveness baseline and reports only 24h/7d recurrence aggregates", () => {
		const report = buildContextFollowupReport({
			records: [baselineQuizChat()],
			events: followUpEvents(),
		});
		assert.equal(report.kind, "phase0-context-followup");
		assert.equal(report.classification, "observational-only");
		assert.equal(report.observationOnly, true);
		assert.equal(report.eventsUsedAsHistoricalInput, false);
		assert.equal(report.realModelQualityConclusion, "not-established");
		assert.equal(report.followUpWindowMs.h24, 24 * 3_600_000);
		assert.equal(report.followUpWindowMs.d7, 7 * DAY);
		assert.deepEqual(report.roles.teacher.followUp24h, {
			state: "observed",
			numerator: 0,
			denominator: 1,
			missing: 0,
		});
		assert.deepEqual(report.roles.teacher.followUp7d, {
			state: "observed",
			numerator: 1,
			denominator: 1,
			missing: 0,
		});
		assert.deepEqual(report.roles.teacher.highConfidenceErrorRecurrence, {
			state: "observed",
			numerator: 1,
			denominator: 1,
			missing: 0,
			initialHighConfidenceMisses: 1,
		});
		assert.equal(
			report.roles.examiner.followUp24h.state,
			"no-denominator",
		);
		const serialized = JSON.stringify(report);
		assert.doesNotMatch(
			serialized,
			/chat_secret|course_secret|node_secret|provider_secret|model_secret|SECRET_|call_secret|call_retry/,
		);
		assert.doesNotMatch(serialized, /[a-f0-9]{32,}/i);
	});

	it("marks an empty events ledger explicitly instead of fabricating observations", () => {
		const report = buildContextFollowupReport({
			records: [baselineQuizChat()],
			events: [],
		});
		assert.ok(report.missing.includes("epistemic-events-empty"));
		assert.equal(report.roles.teacher.followUp24h.state, "no-denominator");
		assert.equal(report.roles.teacher.followUp24h.denominator, 0);
	});
});

describe("context-followup CLI", () => {
	it("reads explicit source and events read-only, validates JSONL, and emits stable sanitized JSON", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-followup-test-"));
		try {
			const sourceDir = path.join(root, "source");
			const eventsDir = path.join(root, "events");
			const cwdDir = path.join(root, "cwd");
			const isolated = path.join(root, "isolated");
			fs.mkdirSync(sourceDir);
			fs.mkdirSync(eventsDir);
			fs.mkdirSync(cwdDir);
			fs.mkdirSync(isolated);

			const chatPath = path.join(sourceDir, "chat_secret_base.json");
			fs.writeFileSync(chatPath, JSON.stringify(baselineQuizChat()));
			const eventsPath = path.join(eventsDir, "events.jsonl");
			const validLines = followUpEvents().map((event) => JSON.stringify(event));
			fs.writeFileSync(
				eventsPath,
				`${validLines[0]}\n{corrupt-json-line\n${validLines[1]}\n${JSON.stringify({ eventId: "invalid" })}\n${validLines[2]}\n`,
			);

			const beforeSource = snapshotDir(sourceDir);
			const beforeEvents = snapshotDir(eventsDir);
			const first = runCli(
				["--source", sourceDir, "--events", eventsPath],
				cwdDir,
				isolated,
			);
			const second = runCli(
				["--source", sourceDir, "--events", eventsPath],
				cwdDir,
				isolated,
			);
			assert.equal(first.status, 0, first.stderr);
			assert.equal(first.stderr, "");
			assert.equal(second.status, 0, second.stderr);
			assert.equal(first.stdout, second.stdout);
			assert.deepEqual(fs.readdirSync(cwdDir), []);
			assert.deepEqual(snapshotDir(sourceDir), beforeSource);
			assert.deepEqual(snapshotDir(eventsDir), beforeEvents);

			const report = JSON.parse(first.stdout) as {
				kind: string;
				roles: {
					teacher: {
						followUp24h: { numerator: number; denominator: number };
						followUp7d: { numerator: number; denominator: number };
						highConfidenceErrorRecurrence: {
							numerator: number;
							denominator: number;
						};
					};
				};
				eventLedger: {
					corruptLines: number;
					invalidLines: number;
					complete: boolean;
				};
				missing: string[];
				checks: {
					writesPerformed: number;
					symlinksFollowed: number;
					rawContentInReport: boolean;
				};
			};
			assert.equal(report.kind, "phase0-context-followup");
			assert.deepEqual(report.eventLedger, {
				corruptLines: 1,
				invalidLines: 1,
				complete: false,
			});
			assert.ok(report.missing.includes("epistemic-events-corrupt-lines"));
			assert.ok(report.missing.includes("epistemic-events-invalid-lines"));
			assert.ok(report.missing.includes("epistemic-events-incomplete"));
			assert.equal(report.roles.teacher.followUp24h.numerator, 0);
			assert.equal(report.roles.teacher.followUp24h.denominator, 1);
			assert.equal(report.roles.teacher.followUp7d.numerator, 1);
			assert.equal(report.roles.teacher.followUp7d.denominator, 1);
			assert.equal(
				report.roles.teacher.highConfidenceErrorRecurrence.numerator,
				1,
			);
			assert.equal(
				report.roles.teacher.highConfidenceErrorRecurrence.denominator,
				1,
			);
			assert.equal(report.checks.writesPerformed, 0);
			assert.equal(report.checks.symlinksFollowed, 0);
			assert.equal(report.checks.rawContentInReport, false);

			const forbidden = [
				sourceDir,
				eventsDir,
				eventsPath,
				chatPath,
				"chat_secret_base",
				"chat_secret_retry_fail",
				"call_secret_base",
				"call_retry_fail",
				COURSE,
				NODE,
				PROVIDER,
				MODEL,
				"SECRET_TITLE_TEXT",
				"SECRET_USER_TEXT",
				"SECRET_QUIZ_QUESTION",
				"SECRET_EXPLANATION",
			];
			for (const value of forbidden) {
				assert.equal(first.stdout.includes(value), false, value);
				assert.equal(first.stderr.includes(value), false, value);
			}
			assert.doesNotMatch(first.stdout, /[a-f0-9]{32,}/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects symlinked events/source and oversized event files with fixed path-free codes", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-followup-unsafe-"));
		try {
			const sourceDir = path.join(root, "source");
			const cwdDir = path.join(root, "cwd");
			const isolated = path.join(root, "isolated");
			fs.mkdirSync(sourceDir);
			fs.mkdirSync(cwdDir);
			fs.mkdirSync(isolated);
			const realEvents = path.join(root, "real-events.jsonl");
			fs.writeFileSync(realEvents, `${JSON.stringify(followUpEvents()[0])}\n`);
			const linkedEvents = path.join(root, "linked-events.jsonl");
			fs.symlinkSync(realEvents, linkedEvents);

			const linkedEventsRun = runCli(
				["--source", sourceDir, "--events", linkedEvents],
				cwdDir,
				isolated,
			);
			assert.notEqual(linkedEventsRun.status, 0);
			assert.equal(linkedEventsRun.stdout, "");
			assert.equal(
				linkedEventsRun.stderr.trim(),
				"context-followup: events-symlink",
			);
			assert.equal(linkedEventsRun.stderr.includes(realEvents), false);
			assert.equal(linkedEventsRun.stderr.includes(linkedEvents), false);

			const realSource = path.join(root, "real-source");
			fs.mkdirSync(realSource);
			const linkedSource = path.join(root, "linked-source");
			fs.symlinkSync(realSource, linkedSource);
			const linkedSourceRun = runCli(
				["--source", linkedSource, "--events", realEvents],
				cwdDir,
				isolated,
			);
			assert.notEqual(linkedSourceRun.status, 0);
			assert.equal(linkedSourceRun.stdout, "");
			assert.equal(
				linkedSourceRun.stderr.trim(),
				"context-followup: source-symlink",
			);
			assert.equal(linkedSourceRun.stderr.includes(linkedSource), false);

			assert.deepEqual(readEventLedger(realEvents), {
				events: [followUpEvents()[0]],
				corruptLines: 0,
				invalidLines: 0,
				complete: true,
			});
			assert.throws(
				() => readEventLedger(realEvents, { maxBytes: 4 }),
				(error: unknown) =>
					error instanceof ContextFollowupCliError &&
					error.code === "events-too-large",
			);
			assert.throws(
				() => readEventLedger(path.join(root, "missing.jsonl")),
				(error: unknown) =>
					error instanceof ContextFollowupCliError &&
					error.code === "events-unavailable",
			);
			assert.throws(
				() => readEventLedger(root),
				(error: unknown) =>
					error instanceof ContextFollowupCliError &&
					error.code === "events-not-file",
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("validates explicit arguments without echoing paths", () => {
		assert.throws(
			() => parseArgs(["--events", "events.jsonl"]),
			(error: unknown) =>
				error instanceof ContextFollowupCliError &&
				error.code === "source-required",
		);
		assert.throws(
			() => parseArgs(["--source", "chats"]),
			(error: unknown) =>
				error instanceof ContextFollowupCliError &&
				error.code === "events-required",
		);
		assert.throws(
			() => parseArgs(["--source", "chats", "--events", "e", "--source", "x"]),
			(error: unknown) =>
				error instanceof ContextFollowupCliError &&
				error.code === "duplicate-argument",
		);
		assert.throws(
			() => parseArgs(["--source", "chats", "--events", "e", "--max-files", "0"]),
			(error: unknown) =>
				error instanceof ContextFollowupCliError &&
				error.code === "invalid-integer",
		);
		assert.throws(
			() => parseArgs(["--source", "chats", "--events", "e", "--wat", "1"]),
			(error: unknown) =>
				error instanceof ContextFollowupCliError &&
				error.code === "unknown-argument",
		);
	});
});
