/**
 * Audited teaching-check backfill CLI.
 *
 * Entirely synthetic fixtures in isolated temp directories. Covers dry-run,
 * exact apply/backup, answeredAt preservation and fallback, explicit scope +
 * chapter/course/graph membership checks, clean-pair exclusivity, archive
 * duplicates/idempotency, fail-closed ledger/archive errors, concurrent
 * ledger-change refusal, and CLI output that omits student content.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const {
	BackfillRefused,
	applyBackfill,
	main,
	parseArgs,
	planBackfill,
	readMappings,
} = await import("../scripts/backfill-teach-checks.ts");

const roots: string[] = [];
after(() => {
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

interface Fixture {
	root: string;
	dataDir: string;
	mappingPath: string;
	eventsPath: string;
	archivePath: string;
	alphaChatPath: string;
	betaChatPath: string;
	writeMapping: (mappings: unknown) => string;
	writeChat: (chatId: string, record: unknown) => void;
	writeCourses: (value: unknown) => void;
	writeNodes: (lines: unknown[]) => void;
	writeTombstones: (lines: unknown[]) => void;
	writeEvents: (text: string) => void;
	writeArchive: (name: string, text: string) => void;
	run: (args: string[]) => { code: number; out: string[]; err: string[] };
}

const SECRET_QUESTION = "SECRET_QUESTION_TEXT_SHOULD_NEVER_PRINT";
const SECRET_ANSWER = "SECRET_ANSWER_TEXT_SHOULD_NEVER_PRINT";
const SECRET_CHAT_TITLE = "SECRET_CHAT_TITLE_SHOULD_NEVER_PRINT";

const ALPHA_ANSWERED_AT = "2026-11-01T10:00:00.000Z";
const BETA_RESULT_TS = 1762000005000;
const BETA_TOOL_ISO = new Date(BETA_RESULT_TS).toISOString();

function quizPair(
	chatId: string,
	callId: string,
	rawNodeId: string,
	resultOverrides: Record<string, unknown> = {},
	callOverrides: Record<string, unknown> = {},
): Record<string, unknown>[] {
	const { arguments: argumentOverrides, ...messageOverrides } = callOverrides;
	return [
		{
			id: `${chatId}_assistant_${callId}`,
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: "quiz",
					arguments: {
						type: "check",
						nodeId: rawNodeId,
						question: SECRET_QUESTION,
						options: [
							{ label: "Wrong", value: "wrong" },
							{ label: "Right", value: "right" },
						],
						correctAnswer: "right",
						explanation: SECRET_ANSWER,
						...(argumentOverrides as Record<string, unknown> | undefined),
					},
				},
			],
			stopReason: "toolUse",
			timestamp: 1760000000000,
			provider: "fixture-provider",
			model: "fixture-model",
			...messageOverrides,
		},
		{
			id: `${chatId}_result_${callId}`,
			role: "toolResult",
			toolCallId: callId,
			toolName: "quiz",
			isError: false,
			timestamp: 1760000005000,
			content: [{ type: "text", text: "{}" }],
			details: {
				kind: "quiz",
				tool: "quiz",
				questionType: "check",
				questionText: SECRET_QUESTION,
				dontKnow: false,
				answers: [],
				correct: true,
				confidence: 90,
				answeredAt: ALPHA_ANSWERED_AT,
				...resultOverrides,
			},
		},
	];
}

function writeFile(file: string, text: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text, "utf8");
}

function defaultLedgerLine(eventId = "prior:event:n_other", timestamp = "2026-10-01T00:00:00.000Z"): string {
	return JSON.stringify({
		eventId,
		timestamp,
		courseId: "course_other",
		sourceKind: "practice",
		nodeId: "n_other",
		status: "demonstrated",
		tierEvaluated: 1,
		directAttempt: true,
		hintRung: 0,
	});
}

function defaultNodes(): unknown[] {
	const node = (id: string, name: string, courseIds: string[]) => ({
		id,
		name,
		statement: `${name} statement`,
		aliases: [],
		provenance: [],
		createdAt: "2026-10-01T00:00:00.000Z",
		courseIds,
	});
	return [
		node("n_linear", "Linear", ["course_alg"]),
		node("n_quad", "Quadratic", ["course_alg"]),
		node("n_other", "Other", ["course_other"]),
	];
}

function defaultCourses(): unknown {
	return {
		courses: [
			{
				courseId: "course_alg",
				title: "Algebra",
				memoryPoolId: "conceptual",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
			{
				courseId: "course_other",
				title: "Other",
				memoryPoolId: "conceptual",
				lifecycle: "active",
				prerequisiteCourseIds: [],
				assessmentProfile: { formats: [] },
				targetRetentionBand: [0.8, 0.9],
			},
		],
		chapters: [
			{
				chapterId: "ch_alg_one",
				courseId: "course_alg",
				order: 1,
				title: "One",
				materializationStatus: "materialized",
				nodeIds: ["n_linear", "n_quad"],
			},
			{
				chapterId: "ch_other",
				courseId: "course_other",
				order: 1,
				title: "Other chapter",
				materializationStatus: "materialized",
				nodeIds: ["n_other"],
			},
		],
		milestones: [],
	};
}

function defaultChats(): Record<string, unknown> {
	const alphaMessages = [
		...quizPair("chat_alpha", "call_alpha", "plan-slug-alpha"),
		{
			id: "chat_alpha_user",
			role: "user",
			content: "Unrelated learner prose",
			timestamp: 1760000010000,
		},
	];
	const betaMessages = quizPair(
		"chat_beta",
		"call_beta",
		"plan-slug-beta",
		{
			questionType: "predict",
			dontKnow: true,
			correct: false,
			confidence: 80,
			answeredAt: undefined,
		},
		{
			arguments: { type: "predict" },
		},
	);
	// Rewrite result timestamp and remove answeredAt entirely for fallback.
	const betaResult = betaMessages[1] as Record<string, unknown>;
	betaResult.timestamp = BETA_RESULT_TS;
	const betaDetails = betaResult.details as Record<string, unknown>;
	delete betaDetails.answeredAt;
	return {
		chat_alpha: {
			id: "chat_alpha",
			title: SECRET_CHAT_TITLE,
			createdAt: "2026-10-01T00:00:00.000Z",
			updatedAt: "2026-10-02T00:00:00.000Z",
			version: 3,
			learningContext: {
				courseId: "course_alg",
				chapterId: "ch_alg_one",
				source: "chapter",
				targetNodeIds: ["n_linear", "n_quad"],
				goal: "Learn the selected nodes",
			},
			messages: alphaMessages,
		},
		chat_beta: {
			id: "chat_beta",
			title: SECRET_CHAT_TITLE,
			createdAt: "2026-10-01T00:00:00.000Z",
			updatedAt: "2026-10-02T00:00:00.000Z",
			version: 3,
			learningContext: {
				courseId: "course_alg",
				source: "course",
				targetNodeIds: [],
				goal: "Learn the course",
			},
			messages: betaMessages,
		},
	};
}

function makeFixture(options: {
	alphaMessages?: unknown[];
	betaMessages?: unknown[];
	alphaContext?: Record<string, unknown>;
	betaContext?: Record<string, unknown>;
	alphaKind?: string;
	betaKind?: string;
	events?: string;
	archive?: string | null;
	nodes?: unknown[];
	courses?: unknown;
	tombstones?: unknown[];
	extraFiles?: Record<string, string>;
} = {}): Fixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-backfill-teach-"));
	roots.push(root);
	const dataDir = path.join(root, "data");
	const defaults = defaultChats();
	const alpha = defaults.chat_alpha as Record<string, unknown>;
	const beta = defaults.chat_beta as Record<string, unknown>;
	if (options.alphaMessages) alpha.messages = options.alphaMessages;
	if (options.betaMessages) beta.messages = options.betaMessages;
	if (options.alphaContext) alpha.learningContext = options.alphaContext;
	if (options.betaContext) beta.learningContext = options.betaContext;
	if (options.alphaKind !== undefined) alpha.kind = options.alphaKind;
	if (options.betaKind !== undefined) beta.kind = options.betaKind;

	writeFile(path.join(dataDir, "curriculum", "courses.json"), JSON.stringify(options.courses ?? defaultCourses(), null, "\t"));
	writeFile(
		path.join(dataDir, "graph", "nodes.jsonl"),
		(options.nodes ?? defaultNodes()).map((line) => JSON.stringify(line)).join("\n") + "\n",
	);
	if (options.tombstones?.length) {
		writeFile(
			path.join(dataDir, "graph", "tombstones.jsonl"),
			options.tombstones.map((line) => JSON.stringify(line)).join("\n") + "\n",
		);
	}
	writeFile(
		path.join(dataDir, "epistemic", "events.jsonl"),
		options.events ?? `${defaultLedgerLine()}\n`,
	);
	const archivePath = path.join(dataDir, "epistemic", "events-archive-2026-fall.jsonl");
	if (options.archive !== null) {
		writeFile(archivePath, options.archive ?? `${defaultLedgerLine("archived:prior:n_other", "2026-09-01T00:00:00.000Z")}\n`);
	} else {
		fs.mkdirSync(path.dirname(archivePath), { recursive: true });
	}
	const alphaChatPath = path.join(dataDir, "chats", "chat_alpha.json");
	const betaChatPath = path.join(dataDir, "chats", "chat_beta.json");
	writeFile(alphaChatPath, JSON.stringify(alpha, null, "\t"));
	writeFile(betaChatPath, JSON.stringify(beta, null, "\t"));
	for (const [relative, content] of Object.entries(options.extraFiles ?? {})) {
		writeFile(path.join(dataDir, relative), content);
	}
	const mappingPath = path.join(root, "mapping.json");
	const eventsPath = path.join(dataDir, "epistemic", "events.jsonl");
	const fixture: Fixture = {
		root,
		dataDir,
		mappingPath,
		eventsPath,
		archivePath,
		alphaChatPath,
		betaChatPath,
		writeMapping(mappings) {
			fs.writeFileSync(mappingPath, JSON.stringify(mappings, null, "\t"), "utf8");
			return mappingPath;
		},
		writeChat(chatId, record) {
			writeFile(path.join(dataDir, "chats", `${chatId}.json`), JSON.stringify(record, null, "\t"));
		},
		writeCourses(value) {
			writeFile(path.join(dataDir, "curriculum", "courses.json"), JSON.stringify(value, null, "\t"));
		},
		writeNodes(lines) {
			writeFile(path.join(dataDir, "graph", "nodes.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
		},
		writeTombstones(lines) {
			writeFile(path.join(dataDir, "graph", "tombstones.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
		},
		writeEvents(text) {
			writeFile(eventsPath, text);
		},
		writeArchive(name, text) {
			writeFile(path.join(dataDir, "epistemic", name), text);
		},
		run(args) {
			const out: string[] = [];
			const err: string[] = [];
			const code = main(args, {
				out: (line) => out.push(line),
				err: (line) => err.push(line),
			});
			return { code, out, err };
		},
	};
	return fixture;
}

function alphaMapping(nodeId = "n_linear"): Record<string, string> {
	return { chatId: "chat_alpha", courseId: "course_alg", toolCallId: "call_alpha", nodeId };
}
function betaMapping(nodeId = "n_quad"): Record<string, string> {
	return { chatId: "chat_beta", courseId: "course_alg", toolCallId: "call_beta", nodeId };
}

function filesUnder(dir: string): Map<string, Buffer> {
	const map = new Map<string, Buffer>();
	const walk = (current: string): void => {
		for (const name of fs.readdirSync(current).sort()) {
			const full = path.join(current, name);
			const stat = fs.lstatSync(full);
			if (stat.isDirectory()) walk(full);
			else if (stat.isFile()) map.set(path.relative(dir, full), fs.readFileSync(full));
		}
	};
	walk(dir);
	return map;
}

function assertMapsEqual(a: Map<string, Buffer>, b: Map<string, Buffer>, message?: string): void {
	assert.deepEqual([...a.keys()].sort(), [...b.keys()].sort(), message ?? "file lists differ");
	for (const [key, bytes] of a) {
		assert.ok(bytes.equals(b.get(key)!), `${message ?? "file changed"}: ${key}`);
	}
}

function assertNoStudentContent(lines: string[]): void {
	const joined = lines.join("\n");
	assert.equal(joined.includes(SECRET_QUESTION), false, "question text leaked");
	assert.equal(joined.includes(SECRET_ANSWER), false, "answer/explanation text leaked");
	assert.equal(joined.includes(SECRET_CHAT_TITLE), false, "chat title leaked");
}

describe("backfill-teach-checks helpers", () => {
	it("parses exact flags and rejects missing/duplicate/unknown arguments", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-backfill-args-"));
		roots.push(root);
		const map = path.join(root, "map.json");
		fs.writeFileSync(map, "[]");
		const parsed = parseArgs(["--data-dir", root, "--mapping", map, "--apply"]);
		assert.equal(parsed.apply, true);
		assert.equal(parsed.dataDir, path.resolve(root));
		assert.throws(() => parseArgs([]), /--data-dir is required/);
		assert.throws(() => parseArgs(["--data-dir", root]), /--mapping is required/);
		assert.throws(() => parseArgs(["--data-dir", root, "--mapping", map, "--force"]), /unknown argument/);
		assert.throws(() => parseArgs(["--data-dir", root, "--data-dir", root, "--mapping", map]), /duplicate --data-dir/);
		assert.throws(() => parseArgs(["--data-dir", path.join(root, "nope"), "--mapping", map]), /does not exist/);
	});

	it("validates the mapping JSON shape strictly and rejects duplicate sources", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-backfill-map-"));
		roots.push(root);
		const file = path.join(root, "map.json");
		const write = (value: unknown) => {
			fs.writeFileSync(file, JSON.stringify(value));
			return file;
		};
		assert.deepEqual(readMappings(write([])), []);
		assert.throws(() => readMappings(write({})), /JSON array/);
		assert.throws(() => readMappings(write([{ chatId: "c", courseId: "x", toolCallId: "t" }])), /exactly chatId/);
		assert.throws(
			() => readMappings(write([{ ...alphaMapping(), extra: "no" }])),
			/exactly chatId/,
		);
		assert.throws(
			() => readMappings(write([{ ...alphaMapping(), chatId: "../escape" }])),
			/unsafe identifier/,
		);
		assert.throws(
			() => readMappings(write([alphaMapping("n_linear"), alphaMapping("n_quad")])),
			/duplicates the quiz source/,
		);
	});
});

describe("backfill-teach-checks planning and apply", () => {
	it("dry run validates without touching any file and omits student content", () => {
		const fixture = makeFixture();
		fixture.writeMapping([alphaMapping(), betaMapping()]);
		const before = filesUnder(fixture.dataDir);
		const result = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath]);
		assert.equal(result.code, 0, result.err.join("\n"));
		assert.ok(result.out.some((line) => line.includes("would append: 2")));
		assert.ok(result.out.some((line) => line.includes("skipped existing: 0")));
		assert.ok(!result.out.some((line) => line.includes("backup:")));
		assertNoStudentContent([...result.out, ...result.err]);
		assertMapsEqual(before, filesUnder(fixture.dataDir), "dry run must not write");
	});

	it("applies an append-only batch with exact backup and preserves original event fields", () => {
		const fixture = makeFixture();
		fixture.writeMapping([alphaMapping("n_linear"), betaMapping("n_quad")]);
		const originalEvents = fs.readFileSync(fixture.eventsPath);
		const originalArchive = fs.readFileSync(fixture.archivePath);
		const before = filesUnder(fixture.dataDir);

		const result = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
		assert.equal(result.code, 0, result.err.join("\n"));
		assert.ok(result.out.some((line) => line.includes("appended: 2")));
		assert.ok(result.out.some((line) => line.includes("skipped existing: 0")));
		assertNoStudentContent([...result.out, ...result.err]);

		const backupLine = result.out.find((line) => line.startsWith("backup: "));
		assert.ok(backupLine, "apply prints the backup path");
		const backupPath = backupLine!.slice("backup: ".length);
		assert.equal(path.isAbsolute(backupPath), true);
		assert.equal(path.dirname(backupPath), path.dirname(fixture.eventsPath));
		assert.match(path.basename(backupPath), /^events\.jsonl\.backfill-teach-checks-.*\.bak$/);
		assert.deepEqual(fs.readFileSync(backupPath), originalEvents, "backup is byte-exact");
		assert.deepEqual(fs.readFileSync(fixture.archivePath), originalArchive, "archive unchanged");

		const afterBytes = fs.readFileSync(fixture.eventsPath);
		assert.ok(afterBytes.subarray(0, originalEvents.length).equals(originalEvents), "original prefix preserved");
		const added = afterBytes.subarray(originalEvents.length).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(added.length, 2);
		assert.deepEqual(added[0], {
			eventId: "chat_alpha:call_alpha:n_linear",
			timestamp: ALPHA_ANSWERED_AT,
			courseId: "course_alg",
			sourceKind: "teach_check",
			nodeId: "n_linear",
			status: "demonstrated",
			tierEvaluated: 1,
			directAttempt: true,
			hintRung: 0,
			confidence: 0.9,
		});
		assert.deepEqual(added[1], {
			eventId: "chat_beta:call_beta:n_quad",
			timestamp: BETA_TOOL_ISO,
			courseId: "course_alg",
			sourceKind: "teach_check",
			nodeId: "n_quad",
			status: "failed",
			errorKind: "cue_miss",
			tierEvaluated: 2,
			directAttempt: false,
			hintRung: 0,
		});
		assert.equal("confidence" in added[1], false, "dontKnow has no confidence");

		const after = filesUnder(fixture.dataDir);
		const backupRel = path.relative(fixture.dataDir, backupPath);
		const expectedKeys = [...before.keys(), backupRel].sort();
		assert.deepEqual([...after.keys()].sort(), expectedKeys, "only events ledger + backup changed");
		for (const [key, bytes] of before) {
			if (key === path.join("epistemic", "events.jsonl")) continue;
			assert.ok(bytes.equals(after.get(key)!), `untouched file changed: ${key}`);
		}

		// Rerun is idempotent: no append, no new backup.
		const backupsBefore = [...after.keys()].filter((key) => key.endsWith(".bak"));
		const rerun = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
		assert.equal(rerun.code, 0, rerun.err.join("\n"));
		assert.ok(rerun.out.some((line) => line.includes("appended: 0")));
		assert.ok(rerun.out.some((line) => line.includes("skipped existing: 2")));
		assert.deepEqual(fs.readFileSync(fixture.eventsPath), afterBytes);
		assert.equal(
			[...filesUnder(fixture.dataDir).keys()].filter((key) => key.endsWith(".bak")).length,
			backupsBefore.length,
		);
	});

	it("preserves answeredAt when present and normalizes confidence / status / tier variants", () => {
		const fixture = makeFixture({
			alphaMessages: quizPair(
				"chat_alpha",
				"call_alpha",
				"slug",
				{ questionType: "apply", correct: false, dontKnow: false, confidence: 55, answeredAt: "2026-11-02T03:04:05.678Z" },
				{ arguments: { type: "apply" } },
			),
		});
		fixture.writeMapping([alphaMapping()]);
		const result = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
		assert.equal(result.code, 0, result.err.join("\n"));
		const events = fs.readFileSync(fixture.eventsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.deepEqual(events.at(-1), {
			eventId: "chat_alpha:call_alpha:n_linear",
			timestamp: "2026-11-02T03:04:05.678Z",
			courseId: "course_alg",
			sourceKind: "teach_check",
			nodeId: "n_linear",
			status: "failed",
			errorKind: "structural",
			tierEvaluated: 2,
			directAttempt: true,
			hintRung: 0,
			confidence: 0.55,
		});
		// Out-of-range confidence is omitted just like existing sync.
		const fixture2 = makeFixture({
			alphaMessages: quizPair("chat_alpha", "call_alpha", "slug", { confidence: 101, correct: true }),
		});
		fixture2.writeMapping([alphaMapping()]);
		const result2 = fixture2.run(["--data-dir", fixture2.dataDir, "--mapping", fixture2.mappingPath, "--apply"]);
		assert.equal(result2.code, 0, result2.err.join("\n"));
		const event2 = JSON.parse(fs.readFileSync(fixture2.eventsPath, "utf8").trim().split("\n").at(-1)!);
		assert.equal("confidence" in event2, false);
	});
});

describe("backfill-teach-checks source validation", () => {
	const rejectedCases: Array<{ name: string; fixture: () => Fixture; mapping?: unknown[] }> = [
		{
			name: "missing quiz call",
			fixture: () => makeFixture(),
			mapping: [{ chatId: "chat_alpha", courseId: "course_alg", toolCallId: "call_missing", nodeId: "n_linear" }],
		},
		{
			name: "missing quiz result",
			fixture: () =>
				makeFixture({
					alphaMessages: quizPair("chat_alpha", "call_alpha", "slug").slice(0, 1),
				}),
		},
		{
			name: "synthetic call id",
			fixture: () =>
				makeFixture({
					alphaMessages: quizPair("chat_alpha", "call_conc_x", "slug"),
				}),
			mapping: [alphaMapping()],
		},
		{
			name: "synthetic provider",
			fixture: () =>
				makeFixture({
					alphaMessages: quizPair("chat_alpha", "call_alpha", "slug", {}, { provider: "synthetic" }),
				}),
		},
		{
			name: "failed assistant turn",
			fixture: () =>
				makeFixture({
					alphaMessages: quizPair("chat_alpha", "call_alpha", "slug", {}, { stopReason: "error" }),
				}),
		},
		{
			name: "aborted assistant turn",
			fixture: () =>
				makeFixture({
					alphaMessages: quizPair("chat_alpha", "call_alpha", "slug", {}, { stopReason: "aborted" }),
				}),
		},
		{
			name: "non-quiz call",
			fixture: () => {
				const messages = quizPair("chat_alpha", "call_alpha", "slug");
				((messages[0]!.content as Array<Record<string, unknown>>)[0]!).name = "explain";
				return makeFixture({ alphaMessages: messages });
			},
		},
		{
			name: "error result",
			fixture: () => {
				const messages = quizPair("chat_alpha", "call_alpha", "slug");
				(messages[1] as Record<string, unknown>).isError = true;
				return makeFixture({ alphaMessages: messages });
			},
		},
		{
			name: "interrupted result",
			fixture: () => {
				const messages = quizPair("chat_alpha", "call_alpha", "slug");
				(messages[1] as Record<string, unknown>).content = [
					{ type: "text", text: "The question was interrupted — the learner never answered; continue without holding a result for it." },
				];
				return makeFixture({ alphaMessages: messages });
			},
		},
		{
			name: "dismissed answer",
			fixture: () => makeFixture({ alphaMessages: quizPair("chat_alpha", "call_alpha", "slug", { dismissed: true }) }),
		},
		{
			name: "question recovery placeholder",
			fixture: () => makeFixture({ alphaMessages: quizPair("chat_alpha", "call_alpha", "slug", { questionRecovery: true }) }),
		},
		{
			name: "contradictory dontKnow+correct",
			fixture: () => makeFixture({ alphaMessages: quizPair("chat_alpha", "call_alpha", "slug", { dontKnow: true, correct: true }) }),
		},
		{
			name: "missing graded correctness",
			fixture: () => {
				const messages = quizPair("chat_alpha", "call_alpha", "slug", { dontKnow: false });
				delete ((messages[1] as Record<string, unknown>).details as Record<string, unknown>).correct;
				return makeFixture({ alphaMessages: messages });
			},
		},
		{
			name: "invalid answeredAt",
			fixture: () => makeFixture({ alphaMessages: quizPair("chat_alpha", "call_alpha", "slug", { answeredAt: "not-a-time" }) }),
		},
		{
			name: "duplicate result source",
			fixture: () => {
				const messages = quizPair("chat_alpha", "call_alpha", "slug");
				const duplicate = { ...(messages[1] as Record<string, unknown>), id: "dup_result" };
				return makeFixture({ alphaMessages: [...messages, duplicate] });
			},
		},
		{
			name: "duplicate call source",
			fixture: () => {
				const messages = quizPair("chat_alpha", "call_alpha", "slug");
				const duplicate = structuredClone(messages[0]!) as Record<string, unknown>;
				duplicate.id = "dup_call";
				return makeFixture({ alphaMessages: [...messages, duplicate] });
			},
		},
		{
			name: "result before call",
			fixture: () =>
				makeFixture({
					alphaMessages: [...quizPair("chat_alpha", "call_alpha", "slug")].reverse(),
				}),
		},
		{
			name: "non-teaching chat kind",
			fixture: () => makeFixture({ alphaKind: "practice" }),
		},
	];

	for (const testCase of rejectedCases) {
		it(`rejects ${testCase.name} without writing`, () => {
			const fixture = testCase.fixture();
			fixture.writeMapping(testCase.mapping ?? [alphaMapping()]);
			const before = filesUnder(fixture.dataDir);
			const result = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
			assert.equal(result.code, 1);
			assert.ok(result.err.some((line) => line.startsWith("refused: ")));
			assertNoStudentContent([...result.out, ...result.err]);
			assertMapsEqual(before, filesUnder(fixture.dataDir), "rejected run must not write");
		});
	}

	it("rejects missing learningContext when the property is absent", () => {
		const fixture = makeFixture();
		const raw = JSON.parse(fs.readFileSync(fixture.alphaChatPath, "utf8")) as Record<string, unknown>;
		delete raw.learningContext;
		fs.writeFileSync(fixture.alphaChatPath, JSON.stringify(raw));
		fixture.writeMapping([alphaMapping()]);
		const before = filesUnder(fixture.dataDir);
		const result = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
		assert.equal(result.code, 1);
		assertMapsEqual(before, filesUnder(fixture.dataDir));
	});

	it("rejects mismatched course, chapter, scope target, graph and course membership", () => {
		const cases: Array<{ name: string; setup: (f: Fixture) => void; mapping: Record<string, string> }> = [
			{
				name: "mapping course differs from chat scope",
				setup: () => {},
				mapping: { ...alphaMapping(), courseId: "course_other" },
			},
			{
				name: "unknown curriculum course",
				setup: () => {},
				mapping: { ...alphaMapping(), courseId: "course_missing" },
			},
			{
				name: "unknown mapped node",
				setup: () => {},
				mapping: alphaMapping("n_missing"),
			},
			{
				name: "node outside chapter",
				setup: (f) => {
					const courses = defaultCourses() as {
						courses: unknown[];
						chapters: Array<Record<string, unknown>>;
						milestones: unknown[];
					};
					courses.chapters[0]!.nodeIds = ["n_linear"];
					f.writeCourses(courses);
				},
				mapping: alphaMapping("n_quad"),
			},
			{
				name: "node belongs to another course",
				setup: (f) => {
					const courses = defaultCourses() as {
						courses: unknown[];
						chapters: Array<Record<string, unknown>>;
						milestones: unknown[];
					};
					courses.chapters[0]!.nodeIds = ["n_linear"];
					f.writeCourses(courses);
				},
				mapping: alphaMapping("n_other"),
			},
			{
				name: "node outside explicit chapter scope target",
				setup: (f) => {
					const chat = JSON.parse(fs.readFileSync(f.alphaChatPath, "utf8")) as Record<string, unknown>;
					(chat.learningContext as Record<string, unknown>).targetNodeIds = ["n_linear"];
					fs.writeFileSync(f.alphaChatPath, JSON.stringify(chat));
				},
				mapping: alphaMapping("n_quad"),
			},
			{
				name: "chapterId missing from mapped course",
				setup: (f) => {
					const chat = JSON.parse(fs.readFileSync(f.alphaChatPath, "utf8")) as Record<string, unknown>;
					(chat.learningContext as Record<string, unknown>).chapterId = "ch_missing";
					fs.writeFileSync(f.alphaChatPath, JSON.stringify(chat));
				},
				mapping: alphaMapping("n_linear"),
			},
			{
				name: "retired tombstoned node",
				setup: (f) => {
					const nodes = defaultNodes().map((node) => ({ ...(node as Record<string, unknown>) }));
					nodes.push({
						id: "n_old",
						name: "Old",
						statement: "Old statement",
						aliases: [],
						provenance: [],
						createdAt: "2026-10-01T00:00:00.000Z",
						courseIds: ["course_alg"],
					});
					f.writeNodes(nodes);
					f.writeTombstones([
						{
							id: "tb_old",
							kind: "merge_into",
							fromIds: ["n_old"],
							toId: "n_linear",
							reason: "merged",
							createdAt: "2026-10-02T00:00:00.000Z",
						},
					]);
					const chat = JSON.parse(fs.readFileSync(f.alphaChatPath, "utf8")) as Record<string, unknown>;
					const context = chat.learningContext as Record<string, unknown>;
					context.targetNodeIds = ["n_linear", "n_old"];
					fs.writeFileSync(f.alphaChatPath, JSON.stringify(chat));
				},
				mapping: alphaMapping("n_old"),
			},
		];
		for (const testCase of cases) {
			const fixture = makeFixture();
			testCase.setup(fixture);
			fixture.writeMapping([testCase.mapping]);
			const before = filesUnder(fixture.dataDir);
			const result = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
			assert.equal(result.code, 1, `${testCase.name} must fail`);
			assertMapsEqual(before, filesUnder(fixture.dataDir), `${testCase.name} must not write`);
		}
	});
});

describe("backfill-teach-checks ledger safety", () => {
	it("skips an eventId already present in an archive shard without writing", () => {
		const fixture = makeFixture();
		const archived = {
			eventId: "chat_alpha:call_alpha:n_linear",
			timestamp: "2020-01-01T00:00:00.000Z",
			courseId: "course_alg",
			sourceKind: "teach_check",
			nodeId: "n_linear",
			status: "demonstrated",
			tierEvaluated: 1,
			directAttempt: true,
			hintRung: 0,
		};
		fixture.writeArchive("events-archive-2026-fall.jsonl", `${JSON.stringify(archived)}\n`);
		fixture.writeMapping([alphaMapping()]);
		const before = filesUnder(fixture.dataDir);
		const result = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
		assert.equal(result.code, 0, result.err.join("\n"));
		assert.ok(result.out.some((line) => line.includes("appended: 0")));
		assert.ok(result.out.some((line) => line.includes("skipped existing: 1")));
		assertMapsEqual(before, filesUnder(fixture.dataDir));
	});

	it("fails closed when the same quiz source already exists for another node", () => {
		const fixture = makeFixture();
		const conflicting = {
			eventId: "chat_alpha:call_alpha:n_quad",
			timestamp: ALPHA_ANSWERED_AT,
			courseId: "course_alg",
			sourceKind: "teach_check",
			nodeId: "n_quad",
			status: "demonstrated",
			tierEvaluated: 1,
			directAttempt: true,
			hintRung: 0,
		};
		fixture.writeArchive("events-archive-2026-fall.jsonl", `${JSON.stringify(conflicting)}\n`);
		fixture.writeMapping([alphaMapping("n_linear")]);
		const before = filesUnder(fixture.dataDir);
		const result = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
		assert.equal(result.code, 1);
		assert.match(result.err.join("\n"), /another node/);
		assertMapsEqual(before, filesUnder(fixture.dataDir));
	});

	it("fails closed on corrupt archives and contradictory archived duplicates", () => {
		const corrupt = makeFixture();
		corrupt.writeArchive("events-archive-bad.jsonl", "{truncated\n");
		corrupt.writeMapping([alphaMapping()]);
		const beforeCorrupt = filesUnder(corrupt.dataDir);
		const corruptResult = corrupt.run(["--data-dir", corrupt.dataDir, "--mapping", corrupt.mappingPath, "--apply"]);
		assert.equal(corruptResult.code, 1);
		assert.match(corruptResult.err.join("\n"), /malformed JSON/);
		assertMapsEqual(beforeCorrupt, filesUnder(corrupt.dataDir));

		const duplicate = makeFixture();
		const lineA = JSON.stringify({
			eventId: "chat_alpha:call_alpha:n_linear",
			timestamp: "2026-01-01T00:00:00.000Z",
		});
		const lineB = JSON.stringify({
			eventId: "chat_alpha:call_alpha:n_linear",
			timestamp: "2026-01-02T00:00:00.000Z",
		});
		duplicate.writeArchive("events-archive-2026-fall.jsonl", `${lineA}\n${lineB}\n`);
		duplicate.writeMapping([alphaMapping()]);
		const beforeDuplicate = filesUnder(duplicate.dataDir);
		const duplicateResult = duplicate.run(["--data-dir", duplicate.dataDir, "--mapping", duplicate.mappingPath, "--apply"]);
		assert.equal(duplicateResult.code, 1);
		assert.match(duplicateResult.err.join("\n"), /contradictory duplicate/);
		assertMapsEqual(beforeDuplicate, filesUnder(duplicate.dataDir));
	});

	it("refuses a concurrent change to events.jsonl after the backup check", () => {
		const fixture = makeFixture();
		fixture.writeMapping([alphaMapping()]);
		const options = parseArgs(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
		const plan = planBackfill(options);
		const before = fs.readFileSync(fixture.eventsPath);
		let injected = false;
		assert.throws(
			() =>
				applyBackfill(fixture.dataDir, plan, {
					beforeAppend: () => {
						injected = true;
						fs.appendFileSync(fixture.eventsPath, `${defaultLedgerLine("concurrent:event:n_other")}\n`);
					},
				}),
			BackfillRefused,
		);
		assert.equal(injected, true);
		const after = fs.readFileSync(fixture.eventsPath);
		assert.ok(after.subarray(0, before.length).equals(before));
		assert.equal(after.toString("utf8").includes("chat_alpha:call_alpha:n_linear"), false);
		assert.equal(
			fs.readdirSync(path.dirname(fixture.eventsPath)).some((name) => name.endsWith(".bak")),
			false,
			"unapplied backup is removed on refusal",
		);
	});

	it("does not read settings or unrelated chats", () => {
		const fixture = makeFixture({
			archive: null,
			extraFiles: {
				"settings.json": "{ this is deliberately not valid json / SECRET_SETTINGS",
				"chats/chat_unrelated.json": "{ this is deliberately not valid json / SECRET_UNRELATED",
				"auth.json": "SECRET_AUTH",
			},
		});
		fixture.writeMapping([alphaMapping()]);
		const result = fixture.run(["--data-dir", fixture.dataDir, "--mapping", fixture.mappingPath, "--apply"]);
		assert.equal(result.code, 0, result.err.join("\n"));
		assert.equal(fs.readFileSync(path.join(fixture.dataDir, "settings.json"), "utf8").includes("SECRET_SETTINGS"), true);
		assert.equal(fs.readFileSync(path.join(fixture.dataDir, "chats", "chat_unrelated.json"), "utf8").includes("SECRET_UNRELATED"), true);
	});

	it("works through the documented node --import tsx command line", () => {
		const fixture = makeFixture();
		fixture.writeMapping([alphaMapping()]);
		const spawned = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"scripts/backfill-teach-checks.ts",
				"--data-dir",
				fixture.dataDir,
				"--mapping",
				fixture.mappingPath,
			],
			{ cwd: process.cwd(), encoding: "utf8", timeout: 15000, env: { ...process.env, NODE_ENV: "test" } },
		);
		assert.equal(spawned.status, 0, spawned.stderr);
		assert.match(spawned.stdout, /would append: 1/);
		assert.equal(spawned.stdout.includes(SECRET_QUESTION), false);
		assert.equal(spawned.stderr.includes(SECRET_QUESTION), false);
	});
});
