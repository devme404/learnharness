/**
 * Safe one-time Flashcards curation CLI.
 *
 * Entirely synthetic fixtures in isolated temp directories. Covers exact
 * mapping/source/card matching, unreviewed + unrevised single-cue guards,
 * rewrite preservation, archive cleanup consistent with plugin deletion,
 * byte-exact timestamped backup, restore, concurrent-change refusal, atomic
 * replacement failure, idempotent reruns, CLI output without card content,
 * and actual plugin-store readability of both applied and restored files.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { writeFileAtomicSync } from "../src/store/atomic-write.ts";

const require = createRequire(import.meta.url);
const { openStore } = require("../plugins/flashcards/src/store.cjs") as {
	openStore: (directory: string) => { get: () => unknown };
};

const {
	CurationRefused,
	applyCuration,
	main,
	parseArgs,
	planCuration,
	readMappings,
} = await import("../scripts/curate-flashcards.ts");

const roots: string[] = [];
after(() => {
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

type JsonRecord = Record<string, unknown>;

const SECRET_OLD_Q = "SECRET_OLD_QUESTION_TEXT_SHOULD_NOT_LOG";
const SECRET_OLD_A = "SECRET_OLD_ANSWER_TEXT_SHOULD_NOT_LOG";
const SECRET_NEW_Q = "SECRET_NEW_QUESTION_TEXT_SHOULD_NOT_LOG";
const SECRET_NEW_A = "SECRET_NEW_ANSWER_TEXT_SHOULD_NOT_LOG";
const SECRET_NAME = "SECRET_CARD_NAME_SHOULD_NOT_LOG";
const SECRET_SOURCE = "missed_question:SECRET_SOURCE_KEY_SHOULD_NOT_LOG";
const SECRET_KEEP_Q = "SECRET_UNRELATED_KEEP_QUESTION";

const SETTINGS = {
	retention: 0.9,
	learningSteps: [1, 10],
	relearningSteps: [10],
	dayStart: 4,
	fuzz: false,
	chunkBudget: 4000,
	modelOverride: null,
};

function initialSchedule(now = 1_700_000_000_000): JsonRecord {
	return {
		due: now,
		stability: 0,
		difficulty: 0,
		elapsed_days: 0,
		scheduled_days: 0,
		reps: 0,
		lapses: 0,
		learning_steps: 0,
		state: 0,
		last_review: null,
	};
}

function baseState(): JsonRecord {
	return {
		version: 1,
		revision: 7,
		settings: structuredClone(SETTINGS),
		decks: [],
		propositions: {},
		reviews: [],
		batches: [],
		creationReceipts: [],
		deletionReceipts: [],
		candidateSources: [],
	};
}

function ensureDeck(state: JsonRecord, id: string, name = `Deck ${id}`): JsonRecord {
	const decks = state.decks as JsonRecord[];
	let deck = decks.find((candidate) => candidate.id === id);
	if (!deck) {
		deck = { id, name, newLimit: 20, propositionIds: [] };
		decks.push(deck);
	}
	return deck;
}

interface CandidateSpec {
	propId: string;
	cueId: string;
	sourceKey: string;
	question: string;
	answer: string;
	name: string;
	deckId: string;
	origin?: string;
	version?: number;
}

function addCandidate(
	state: JsonRecord,
	spec: CandidateSpec,
): { proposition: JsonRecord; cue: JsonRecord; deck: JsonRecord } {
	const deck = ensureDeck(state, spec.deckId);
	const cue: JsonRecord = {
		id: spec.cueId,
		question: spec.question,
		answer: spec.answer,
		latestRating: null,
		sourceKey: spec.sourceKey,
	};
	const proposition: JsonRecord = {
		id: spec.propId,
		origin: spec.origin ?? "manual",
		name: spec.name,
		statement: "",
		cues: [cue],
		schedule: initialSchedule(),
		firstReviewedAt: null,
		learningCueId: null,
		version: spec.version ?? 1,
	};
	(state.propositions as JsonRecord)[spec.propId] = proposition;
	if (!(deck.propositionIds as string[]).includes(spec.propId)) {
		(deck.propositionIds as string[]).push(spec.propId);
	}
	(state.candidateSources as JsonRecord[]).push({
		sourceKey: spec.sourceKey,
		propositionId: spec.propId,
		cueId: spec.cueId,
	});
	(state.creationReceipts as JsonRecord[]).push({
		requestId: `request-${spec.propId}`,
		hash: `hash-${spec.propId}`,
		propositionId: spec.propId,
		cueId: spec.cueId,
		sourceKey: spec.sourceKey,
	});
	return { proposition, cue, deck };
}

interface Fixture {
	root: string;
	dataDir: string;
	file: string;
	mappingPath: string;
	originalBytes: Buffer;
	originalState: JsonRecord;
	writeMapping: (value: unknown) => void;
	writeState: (value: unknown) => void;
	readState: () => JsonRecord;
	backups: () => string[];
	run: (args: string[]) => { code: number; out: string[]; err: string[] };
}

function makeFixture(state: JsonRecord, mappings: unknown[]): Fixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-curate-flashcards-"));
	roots.push(root);
	const dataDir = path.join(root, "data");
	const file = path.join(dataDir, "flashcards.json");
	const mappingPath = path.join(root, "mapping.json");
	fs.mkdirSync(dataDir, { recursive: true });
	fs.writeFileSync(file, JSON.stringify(state), "utf8");
	fs.writeFileSync(mappingPath, JSON.stringify(mappings), "utf8");
	const originalBytes = fs.readFileSync(file);
	const originalState = JSON.parse(originalBytes.toString("utf8")) as JsonRecord;
	const fixture: Fixture = {
		root,
		dataDir,
		file,
		mappingPath,
		originalBytes,
		originalState,
		writeMapping(value) {
			fs.writeFileSync(mappingPath, JSON.stringify(value), "utf8");
		},
		writeState(value) {
			fs.writeFileSync(file, JSON.stringify(value), "utf8");
		},
		readState() {
			return JSON.parse(fs.readFileSync(file, "utf8")) as JsonRecord;
		},
		backups() {
			return fs
				.readdirSync(dataDir)
				.filter((name) => name.includes(".curate-flashcards-") && name.endsWith(".bak"))
				.sort();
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

function assertNoSecrets(lines: string[]): void {
	const joined = lines.join("\n");
	for (const secret of [
		SECRET_OLD_Q,
		SECRET_OLD_A,
		SECRET_NEW_Q,
		SECRET_NEW_A,
		SECRET_NAME,
		SECRET_SOURCE,
		SECRET_KEEP_Q,
	]) {
		assert.equal(joined.includes(secret), false, "CLI output leaked card content");
	}
}

function tempLeftovers(directory: string): string[] {
	return fs.readdirSync(directory).filter((name) => name.includes(".tmp-"));
}

function rewriteMapping(): JsonRecord {
	return {
		propositionId: "manual:rewrite",
		cueId: "cue-rewrite",
		sourceKey: "key_condition:n1:0",
		oldQuestion: SECRET_OLD_Q,
		oldAnswer: SECRET_OLD_A,
		action: "rewrite",
		question: SECRET_NEW_Q,
		answer: SECRET_NEW_A,
		name: SECRET_NAME,
	};
}

function archiveMapping(): JsonRecord {
	return {
		propositionId: "manual:archive",
		cueId: "cue-archive",
		sourceKey: SECRET_SOURCE,
		oldQuestion: "Archive old question",
		oldAnswer: "Archive old answer",
		action: "archive",
	};
}

function richFixture(): Fixture {
	const state = baseState();
	const rewriteDeck = ensureDeck(state, "deck-rewrite", "Rewrite deck");
	ensureDeck(state, "deck-archive-only", "Archive only");
	const sharedDeck = ensureDeck(state, "deck-shared", "Shared");
	ensureDeck(state, "deck-unrelated-empty", "Unrelated empty");
	const unrelatedDeck = ensureDeck(state, "deck-unrelated", "Unrelated");
	addCandidate(state, {
		propId: "manual:rewrite",
		cueId: "cue-rewrite",
		sourceKey: "key_condition:n1:0",
		question: SECRET_OLD_Q,
		answer: SECRET_OLD_A,
		name: "Old name",
		deckId: "deck-rewrite",
	});
	const archived = addCandidate(state, {
		propId: "manual:archive",
		cueId: "cue-archive",
		sourceKey: SECRET_SOURCE,
		question: "Archive old question",
		answer: "Archive old answer",
		name: "Archive name",
		deckId: "deck-archive-only",
	});
	const keep = addCandidate(state, {
		propId: "manual:keep",
		cueId: "cue-keep",
		sourceKey: "missed_question:keep",
		question: SECRET_KEEP_Q,
		answer: "Keep answer",
		name: "Keep name",
		deckId: "deck-unrelated",
	});
	// Shared deck contains both the archived and an unrelated card.
	(sharedDeck.propositionIds as string[]).push("manual:archive", "manual:keep");
	// Keep card has real review state and history that must survive untouched.
	keep.proposition.schedule = {
		due: 1_700_100_000_000,
		stability: 2.5,
		difficulty: 5.2,
		elapsed_days: 12,
		scheduled_days: 30,
		reps: 2,
		lapses: 1,
		learning_steps: 0,
		state: 3,
		last_review: 1_699_500_000_000,
	};
	keep.proposition.firstReviewedAt = 1_699_000_000_000;
	keep.proposition.learningCueId = "cue-keep";
	keep.proposition.version = 3;
	keep.cue.latestRating = 2;
	keep.cue.lastReviewedAt = 1_699_500_000_000;
	(state.reviews as JsonRecord[]).push(
		{
			id: "review-1",
			requestId: "rate-keep",
			ticketId: "ticket-keep",
			propositionId: "manual:keep",
			cueId: "cue-keep",
			rating: 3,
			at: 1_699_500_000_000,
			before: initialSchedule(),
			after: structuredClone(keep.proposition.schedule),
			introduced: true,
			deckIds: ["deck-unrelated"],
			settings: structuredClone(SETTINGS),
		},
		{
			id: "review-history-only",
			propositionId: "old-proposition",
			cueId: "old-cue",
			rating: 4,
			at: 1_600_000_000_000,
		},
	);
	(state.deletionReceipts as JsonRecord[]).push({
		requestId: "existing-deletion",
		hash: "existing-hash",
	});
	// Avoid unused variable churn while confirming deck ownership.
	assert.ok(rewriteDeck.id && unrelatedDeck.id && archived.proposition.id);
	return makeFixture(state, [rewriteMapping(), archiveMapping()]);
}

describe("curate-flashcards argument and mapping validation", () => {
	it("parses exact absolute flags and rejects missing, duplicate, relative or unknown arguments", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-curate-args-"));
		roots.push(root);
		const file = path.join(root, "flashcards.json");
		const mapping = path.join(root, "mapping.json");
		fs.writeFileSync(file, "{}");
		fs.writeFileSync(mapping, "[]");
		const parsed = parseArgs(["--file", file, "--mapping", mapping, "--apply"]);
		assert.equal(parsed.apply, true);
		assert.equal(parsed.filePath, file);
		assert.equal(parsed.mappingPath, mapping);
		assert.equal(parseArgs([`--file=${file}`, `--mapping=${mapping}`]).apply, false);
		assert.throws(() => parseArgs([]), /--file is required/);
		assert.throws(() => parseArgs(["--file", file]), /--mapping is required/);
		assert.throws(
			() => parseArgs(["--file", "relative.json", "--mapping", mapping]),
			/absolute path/,
		);
		assert.throws(
			() => parseArgs(["--file", file, "--mapping", mapping, "--force"]),
			/unknown argument/,
		);
		assert.throws(
			() => parseArgs(["--file", file, "--file", file, "--mapping", mapping]),
			/duplicate --file/,
		);
		assert.throws(
			() => parseArgs(["--file", path.join(root, "missing.json"), "--mapping", mapping]),
			/is missing/,
		);
	});

	it("validates mapping shape strictly and refuses duplicate identities", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-curate-map-"));
		roots.push(root);
		const file = path.join(root, "mapping.json");
		const write = (value: unknown) => {
			fs.writeFileSync(file, JSON.stringify(value));
			return file;
		};
		assert.equal(readMappings(write([])).length, 0);
		const validRewrite = rewriteMapping();
		const validArchive = archiveMapping();
		assert.equal(readMappings(write([validRewrite, validArchive])).length, 2);
		assert.throws(() => readMappings(write({})), /JSON array/);
		assert.throws(
			() => readMappings(write([{ ...validRewrite, extra: true }])),
			/unknown field/,
		);
		assert.throws(
			() => readMappings(write([{ ...validRewrite, cueId: undefined }])),
			/required|non-empty/,
		);
		assert.throws(
			() => readMappings(write([{ ...validRewrite, oldQuestion: "   " }])),
			/oldQuestion/,
		);
		assert.throws(
			() => readMappings(write([{ ...validRewrite, action: "delete" }])),
			/action/,
		);
		assert.throws(
			() => readMappings(write([{ ...validRewrite, question: undefined, answer: undefined, name: undefined }])),
			/needs question, answer, or name/,
		);
		assert.throws(
			() => readMappings(write([{ ...validArchive, question: SECRET_NEW_Q }])),
			/cannot include rewrite fields/,
		);
		assert.throws(
			() => readMappings(write([validRewrite, { ...validRewrite, cueId: "other" }])),
			/duplicates propositionId/,
		);
		assert.throws(
			() => readMappings(write([validRewrite, { ...validRewrite, propositionId: "other" }])),
			/duplicates cueId/,
		);
		assert.throws(
			() => readMappings(write([validRewrite, { ...validRewrite, propositionId: "other", cueId: "other" }])),
			/duplicates sourceKey/,
		);
		fs.writeFileSync(file, "{truncated SECRET_MAPPING");
		assert.throws(() => readMappings(file), (error: unknown) => {
			assert.ok(error instanceof CurationRefused);
			assert.equal(error.message.includes("SECRET_MAPPING"), false);
			return true;
		});
	});
});

describe("curate-flashcards dry run and apply", () => {
	it("dry run validates without writing or backing up and omits all card content", () => {
		const fixture = richFixture();
		const result = fixture.run([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
		]);
		assert.equal(result.code, 0, result.err.join("\n"));
		assert.ok(result.out.includes("would rewrite: 1"));
		assert.ok(result.out.includes("would archive: 1"));
		assert.ok(result.out.includes("skipped: 0"));
		assert.ok(result.out.some((line) => line.includes("dry run: no changes written")));
		assert.equal(result.out.some((line) => line.startsWith("backup:")), false);
		assertNoSecrets([...result.out, ...result.err]);
		assert.deepEqual(fs.readFileSync(fixture.file), fixture.originalBytes);
		assert.deepEqual(fixture.backups(), []);
	});

	it("rewrites in place preserving IDs and schedule and archives with plugin-consistent cleanup", () => {
		const fixture = richFixture();
		const result = fixture.run([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
			"--apply",
		]);
		assert.equal(result.code, 0, result.err.join("\n"));
		assert.ok(result.out.includes("rewritten: 1"));
		assert.ok(result.out.includes("archived: 1"));
		assert.ok(result.out.includes("skipped: 0"));
		assert.ok(result.out.includes("applied"));
		assertNoSecrets([...result.out, ...result.err]);

		const backupLine = result.out.find((line) => line.startsWith("backup: "));
		assert.ok(backupLine, "apply prints the backup path");
		const backupPath = backupLine!.slice("backup: ".length);
		assert.equal(path.isAbsolute(backupPath), true);
		assert.equal(path.dirname(backupPath), fixture.dataDir);
		assert.match(
			path.basename(backupPath),
			/^flashcards\.json\.curate-flashcards-.*\.bak$/,
		);
		assert.deepEqual(fs.readFileSync(backupPath), fixture.originalBytes);
		assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
		assert.deepEqual(fixture.backups(), [path.basename(backupPath)]);
		assert.deepEqual(tempLeftovers(fixture.dataDir), []);

		const after = fixture.readState();
		const before = fixture.originalState;
		assert.equal(after.revision, (before.revision as number) + 1);
		assert.deepEqual(after.settings, before.settings);
		assert.deepEqual(after.reviews, before.reviews);
		assert.deepEqual(after.batches, before.batches);

		const rewrittenBefore = (before.propositions as JsonRecord)["manual:rewrite"] as JsonRecord;
		const rewrittenAfter = (after.propositions as JsonRecord)["manual:rewrite"] as JsonRecord;
		assert.ok(rewrittenAfter);
		assert.equal(rewrittenAfter.id, rewrittenBefore.id);
		assert.equal(rewrittenAfter.name, SECRET_NAME);
		assert.deepEqual(rewrittenAfter.schedule, rewrittenBefore.schedule);
		assert.equal(rewrittenAfter.firstReviewedAt, null);
		assert.equal(rewrittenAfter.learningCueId, null);
		assert.equal(rewrittenAfter.version, (rewrittenBefore.version as number) + 1);
		const cueBefore = (rewrittenBefore.cues as JsonRecord[])[0]!;
		const cueAfter = (rewrittenAfter.cues as JsonRecord[])[0]!;
		assert.equal(cueAfter.id, cueBefore.id);
		assert.equal(cueAfter.sourceKey, cueBefore.sourceKey);
		assert.equal(cueAfter.question, SECRET_NEW_Q);
		assert.equal(cueAfter.answer, SECRET_NEW_A);
		assert.equal(cueAfter.latestRating, null);

		const archivedBefore = before.propositions as JsonRecord;
		const archivedAfter = after.propositions as JsonRecord;
		assert.equal(Object.hasOwn(archivedAfter, "manual:archive"), false);
		assert.equal(Object.hasOwn(archivedAfter, "manual:keep"), true);
		assert.deepEqual(archivedAfter["manual:keep"], archivedBefore["manual:keep"]);
		const afterText = JSON.stringify(after);
		assert.equal(afterText.includes("Archive old question"), false);
		assert.equal(afterText.includes("Archive old answer"), false);

		assert.deepEqual(
			(after.decks as JsonRecord[]).map((deck) => deck.id),
			["deck-rewrite", "deck-shared", "deck-unrelated-empty", "deck-unrelated"],
		);
		const shared = (after.decks as JsonRecord[]).find((deck) => deck.id === "deck-shared")!;
		assert.deepEqual(shared.propositionIds, ["manual:keep"]);

		assert.deepEqual(after.candidateSources, [
			{
				sourceKey: "key_condition:n1:0",
				propositionId: "manual:rewrite",
				cueId: "cue-rewrite",
			},
			{
				sourceKey: "missed_question:keep",
				propositionId: "manual:keep",
				cueId: "cue-keep",
			},
		]);
		// Text-free creation receipts are preserved by plugin deletion so lost
		// retries cannot recreate archived cards; review history is preserved.
		assert.deepEqual(after.creationReceipts, before.creationReceipts);
		const receipts = after.deletionReceipts as JsonRecord[];
		assert.equal(receipts.length, 2);
		assert.deepEqual(receipts[0], { requestId: "existing-deletion", hash: "existing-hash" });
		assert.equal((receipts[1]!.requestId as string).includes("curate-flashcards:archive:"), true);
		assert.match(receipts[1]!.hash as string, /^[0-9a-f]{64}$/);

		// The resulting file remains a valid current plugin store with no migration write.
		const open = openStore(fixture.dataDir);
		assert.deepEqual(open.get(), after);
		assert.deepEqual(fs.readFileSync(fixture.file), Buffer.from(JSON.stringify(after), "utf8"));
	});

	it("removes file-source metadata only for decks emptied by archive and queues durable cleanup", () => {
		const state = baseState();
		const removedDeck = ensureDeck(state, "deck-file-removed", "Removed file deck");
		const keptDeck = ensureDeck(state, "deck-file-kept", "Kept file deck");
		addCandidate(state, {
			propId: "manual:archive",
			cueId: "cue-archive",
			sourceKey: SECRET_SOURCE,
			question: "Archive old question",
			answer: "Archive old answer",
			name: "Archive name",
			deckId: "deck-file-removed",
		});
		ensureDeck(state, "deck-file-kept");
		state.fileSources = {
			"source-removed": {
				id: "source-removed",
				name: "removed.md",
				fingerprint: "fp-1",
				deckId: "deck-file-removed",
				deckName: "Removed file deck",
				newLimit: 20,
			},
			"source-kept": {
				id: "source-kept",
				name: "kept.md",
				fingerprint: "fp-2",
				deckId: "deck-file-kept",
				deckName: "Kept file deck",
				newLimit: 20,
			},
		};
		state.pendingSourceRemovals = ["source-existing"];
		assert.ok(removedDeck && keptDeck);
		const fixture = makeFixture(state, [archiveMapping()]);
		const result = fixture.run([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
			"--apply",
		]);
		assert.equal(result.code, 0, result.err.join("\n"));
		const after = fixture.readState();
		assert.deepEqual(
			(after.decks as JsonRecord[]).map((deck) => deck.id),
			["deck-file-kept"],
		);
		const fileSources = after.fileSources as JsonRecord;
		assert.equal(Object.hasOwn(fileSources, "source-removed"), false);
		assert.equal(Object.hasOwn(fileSources, "source-kept"), true);
		assert.deepEqual(after.pendingSourceRemovals, [
			"source-existing",
			"source-removed",
		]);
		// Conversion source files are left for plugin's durable cleanup queue,
		// not unlinked outside the JSON backup's recovery scope.
		assert.ok(openStore(fixture.dataDir).get());
	});

	it("reruns idempotently without writes, backups, revision changes or duplicate receipts", () => {
		const fixture = richFixture();
		const first = fixture.run([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
			"--apply",
		]);
		assert.equal(first.code, 0, first.err.join("\n"));
		const appliedBytes = fs.readFileSync(fixture.file);
		const appliedState = fixture.readState();
		const backupCount = fixture.backups().length;

		const rerun = fixture.run([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
			"--apply",
		]);
		assert.equal(rerun.code, 0, rerun.err.join("\n"));
		assert.ok(rerun.out.includes("rewritten: 0"));
		assert.ok(rerun.out.includes("archived: 0"));
		assert.ok(rerun.out.includes("skipped: 2"));
		assert.ok(rerun.out.some((line) => line.includes("no changes written")));
		assert.equal(rerun.out.some((line) => line.startsWith("backup:")), false);
		assertNoSecrets([...rerun.out, ...rerun.err]);
		assert.deepEqual(fs.readFileSync(fixture.file), appliedBytes);
		assert.deepEqual(fixture.readState(), appliedState);
		assert.equal(fixture.backups().length, backupCount);

		const dryAgain = fixture.run([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
		]);
		assert.equal(dryAgain.code, 0, dryAgain.err.join("\n"));
		assert.ok(dryAgain.out.includes("would rewrite: 0"));
		assert.ok(dryAgain.out.includes("would archive: 0"));
		assert.ok(dryAgain.out.includes("skipped: 2"));
		assert.deepEqual(fs.readFileSync(fixture.file), appliedBytes);
	});
});

describe("curate-flashcards refusals", () => {
	const refusalCases: Array<{
		name: string;
		setup?: (state: JsonRecord, mappings: JsonRecord[]) => void;
	}> = [
		{
			name: "missing proposition",
			setup: (state, mappings) => {
				delete (state.propositions as JsonRecord)["manual:archive"];
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "cue identity mismatch",
			setup: (state, mappings) => {
				const p = (state.propositions as JsonRecord)["manual:archive"] as JsonRecord;
				(p.cues as JsonRecord[])[0]!.id = "different-cue";
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "source key mismatch",
			setup: (state, mappings) => {
				const p = (state.propositions as JsonRecord)["manual:archive"] as JsonRecord;
				(p.cues as JsonRecord[])[0]!.sourceKey = "different-source";
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "candidate source record mismatch",
			setup: (state, mappings) => {
				(state.candidateSources as JsonRecord[]).pop();
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "old question mismatch",
			setup: (_state, mappings) => {
				const mapping = archiveMapping();
				mapping.oldQuestion = "A different old question";
				mappings[0] = mapping;
			},
		},
		{
			name: "old answer mismatch",
			setup: (_state, mappings) => {
				const mapping = archiveMapping();
				mapping.oldAnswer = "A different old answer";
				mappings[0] = mapping;
			},
		},
		{
			name: "multi-cue proposition",
			setup: (state, mappings) => {
				const p = (state.propositions as JsonRecord)["manual:archive"] as JsonRecord;
				(p.cues as JsonRecord[]).push({
					id: "second-cue",
					question: "Second",
					answer: "Second answer",
					latestRating: null,
					sourceKey: "second-source",
				});
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "revised card version",
			setup: (state, mappings) => {
				const p = (state.propositions as JsonRecord)["manual:archive"] as JsonRecord;
				p.version = 2;
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "reviewed firstReviewedAt",
			setup: (state, mappings) => {
				const p = (state.propositions as JsonRecord)["manual:archive"] as JsonRecord;
				p.firstReviewedAt = 1_650_000_000_000;
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "reviewed schedule state and reps",
			setup: (state, mappings) => {
				const p = (state.propositions as JsonRecord)["manual:archive"] as JsonRecord;
				(p.schedule as JsonRecord).state = 2;
				(p.schedule as JsonRecord).reps = 1;
				(p.schedule as JsonRecord).last_review = 1_650_000_000_000;
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "reviewed cue rating",
			setup: (state, mappings) => {
				const p = (state.propositions as JsonRecord)["manual:archive"] as JsonRecord;
				(p.cues as JsonRecord[])[0]!.latestRating = 3;
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "reviewed pinned learning cue",
			setup: (state, mappings) => {
				const p = (state.propositions as JsonRecord)["manual:archive"] as JsonRecord;
				p.learningCueId = "cue-archive";
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "review history references card",
			setup: (state, mappings) => {
				(state.reviews as JsonRecord[]).push({
					id: "review-archive",
					propositionId: "manual:archive",
					cueId: "cue-archive",
					rating: 3,
					at: 1_650_000_000_000,
				});
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "active generation batch",
			setup: (state, mappings) => {
				(state.batches as JsonRecord[]).push({ id: "batch-1", status: "running" });
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "cancelling generation batch",
			setup: (state, mappings) => {
				(state.batches as JsonRecord[]).push({ id: "batch-1", status: "cancelling" });
				mappings[0] = archiveMapping();
			},
		},
		{
			name: "one bad mapping refuses the whole batch",
			setup: (_state, mappings) => {
				mappings.push({
					...archiveMapping(),
					propositionId: "manual:missing",
					cueId: "cue-missing",
					sourceKey: "missing-source",
				});
			},
		},
	];

	for (const testCase of refusalCases) {
		it(`refuses ${testCase.name} without writing or leaking content`, () => {
			const state = baseState();
			ensureDeck(state, "deck-1");
			addCandidate(state, {
				propId: "manual:rewrite",
				cueId: "cue-rewrite",
				sourceKey: "key_condition:n1:0",
				question: SECRET_OLD_Q,
				answer: SECRET_OLD_A,
				name: "Old name",
				deckId: "deck-1",
			});
			const archived = addCandidate(state, {
				propId: "manual:archive",
				cueId: "cue-archive",
				sourceKey: SECRET_SOURCE,
				question: "Archive old question",
				answer: "Archive old answer",
				name: "Archive name",
				deckId: "deck-1",
			});
			assert.ok(archived.proposition.id);
			const mappings: JsonRecord[] = [archiveMapping()];
			testCase.setup?.(state, mappings);
			const fixture = makeFixture(state, mappings);
			const result = fixture.run([
				"--file",
				fixture.file,
				"--mapping",
				fixture.mappingPath,
				"--apply",
			]);
			assert.equal(result.code, 1, `expected refusal for ${testCase.name}`);
			assert.ok(result.err.some((line) => line.startsWith("refused: ")));
			assertNoSecrets([...result.out, ...result.err]);
			assert.deepEqual(fs.readFileSync(fixture.file), fixture.originalBytes);
			assert.deepEqual(fixture.backups(), []);
			assert.deepEqual(tempLeftovers(fixture.dataDir), []);
		});
	}

	it("refuses malformed or unsupported store files without writing", () => {
		const cases = [
			{ text: "{truncated SECRET_STORE", pattern: /not valid JSON/ },
			{ text: JSON.stringify({ version: 99, revision: 0 }), pattern: /unsupported version/ },
			{
				text: JSON.stringify({
					version: 1,
					revision: 0,
					settings: {},
					decks: [{ id: "d", propositionIds: "not-an-array" }],
					propositions: {},
					reviews: [],
					batches: [],
				}),
				pattern: /malformed deck/,
			},
		];
		for (const testCase of cases) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-curate-badstore-"));
			roots.push(root);
			const file = path.join(root, "flashcards.json");
			const mapping = path.join(root, "mapping.json");
			fs.writeFileSync(file, testCase.text);
			fs.writeFileSync(mapping, "[]");
			const out: string[] = [];
			const err: string[] = [];
			const code = main(["--file", file, "--mapping", mapping, "--apply"], {
				out: (line) => out.push(line),
				err: (line) => err.push(line),
			});
			assert.equal(code, 1);
			assert.match(err.join("\n"), testCase.pattern);
			assert.equal([...out, ...err].join("\n").includes("SECRET_STORE"), false);
			assert.equal(fs.readFileSync(file, "utf8"), testCase.text);
		}
	});
});

describe("curate-flashcards backup, concurrency and restore", () => {
	it("refuses if the original changes before backup and leaves no backup", () => {
		const fixture = richFixture();
		const options = parseArgs([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
			"--apply",
		]);
		const plan = planCuration(options);
		let called = false;
		assert.throws(
			() =>
				applyCuration(plan, {
					beforeBackup: () => {
						called = true;
						fs.appendFileSync(fixture.file, " ");
					},
				}),
			CurationRefused,
		);
		assert.equal(called, true);
		assert.equal(fs.readFileSync(fixture.file, "utf8"), `${fixture.originalBytes.toString("utf8")} `);
		assert.deepEqual(fixture.backups(), []);
	});

	it("refuses if the original changes after backup verification and removes the unused backup", () => {
		const fixture = richFixture();
		const options = parseArgs([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
			"--apply",
		]);
		const plan = planCuration(options);
		let called = false;
		assert.throws(
			() =>
				applyCuration(plan, {
					beforeWrite: () => {
						called = true;
						fs.appendFileSync(fixture.file, " ");
					},
				}),
			CurationRefused,
		);
		assert.equal(called, true);
		assert.equal(fs.readFileSync(fixture.file, "utf8"), `${fixture.originalBytes.toString("utf8")} `);
		assert.deepEqual(fixture.backups(), []);
		assert.deepEqual(tempLeftovers(fixture.dataDir), []);
	});

	it("keeps the original file whole and removes temps on atomic rename failure", (t) => {
		const fixture = richFixture();
		const options = parseArgs([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
			"--apply",
		]);
		const plan = planCuration(options);
		const rename = t.mock.method(fs, "renameSync", () => {
			throw Object.assign(new Error("rename blocked"), { code: "EIO" });
		});
		try {
			assert.throws(() => applyCuration(plan), /rename blocked/);
		} finally {
			rename.mock.restore();
		}
		assert.deepEqual(fs.readFileSync(fixture.file), fixture.originalBytes);
		assert.deepEqual(fixture.backups(), []);
		assert.deepEqual(tempLeftovers(fixture.dataDir), []);
	});

	it("restores the exact original bytes and valid plugin store from the timestamped backup", () => {
		const fixture = richFixture();
		const result = fixture.run([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
			"--apply",
		]);
		assert.equal(result.code, 0, result.err.join("\n"));
		const backupPath = result.out
			.find((line) => line.startsWith("backup: "))!
			.slice("backup: ".length);
		const backupBytes = fs.readFileSync(backupPath);
		assert.deepEqual(backupBytes, fixture.originalBytes);
		assert.equal(
			backupBytes.toString("utf8").includes("Archive old question"),
			true,
			"archived original remains recoverable in the backup",
		);

		writeFileAtomicSync(fixture.file, backupBytes.toString("utf8"), { mode: 0o600 });
		assert.deepEqual(fs.readFileSync(fixture.file), fixture.originalBytes);
		const restored = fixture.readState();
		assert.deepEqual(restored, fixture.originalState);
		assert.deepEqual(openStore(fixture.dataDir).get(), restored);

		const dry = fixture.run([
			"--file",
			fixture.file,
			"--mapping",
			fixture.mappingPath,
		]);
		assert.equal(dry.code, 0, dry.err.join("\n"));
		assert.ok(dry.out.includes("would rewrite: 1"));
		assert.ok(dry.out.includes("would archive: 1"));
	});

	it("works through the documented node --import tsx command line", () => {
		const fixture = richFixture();
		const spawned = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"scripts/curate-flashcards.ts",
				"--file",
				fixture.file,
				"--mapping",
				fixture.mappingPath,
				"--apply",
			],
			{
				cwd: process.cwd(),
				encoding: "utf8",
				timeout: 20000,
				env: { ...process.env, NODE_ENV: "test" },
			},
		);
		assert.equal(spawned.status, 0, spawned.stderr);
		assert.match(spawned.stdout, /rewritten: 1/);
		assert.match(spawned.stdout, /archived: 1/);
		assert.match(spawned.stdout, /backup: /);
		assertNoSecrets([spawned.stdout, spawned.stderr]);
		assert.equal(fixture.backups().length, 1);
	});
});
