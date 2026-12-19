#!/usr/bin/env tsx
/**
 * One-time, backup-first cleanup of explicitly approved old Flashcards.
 *
 * The owner supplies a private mapping JSON array identifying exact old
 * cards. Nothing is inferred from card text or names. Each mapping entry is:
 *
 *   {
 *     propositionId, cueId, sourceKey, oldQuestion, oldAnswer,
 *     action: "rewrite" | "archive",
 *     question?, answer?, name?
 *   }
 *
 * Only a single-cue proposition whose card still exactly matches every
 * mapping field, has not been revised (plugin version 1), and has never been
 * reviewed is touched. Any mismatch or ambiguous state refuses the whole run
 * before writing. Rewrites preserve proposition/cue IDs, source provenance,
 * memberships and schedule; only the named cue fields/proposition name and the
 * plugin version counter change. Archives remove the proposition and its
 * references from decks, candidate sources and plugin source metadata in the
 * same way plugin deletion does, while retaining text-free creation/deletion
 * receipts and all review history.
 *
 * Dry run is the default. `--apply` verifies the original file bytes before
 * backup, writes a unique 0600 timestamped byte-exact backup, verifies the
 * backup and unchanged original again, then atomically replaces the file.
 * Rerunning after a successful apply is a no-op: rewritten cards are recognized
 * by their exact target content and archived cards by a text-free deletion
 * receipt. Console output never includes card questions, answers, names,
 * source keys or other content.
 *
 * Usage:
 *   node --import tsx scripts/curate-flashcards.ts \
 *     --file /abs/path/to/flashcards.json \
 *     --mapping /abs/path/to/mapping.json [--apply]
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";

export interface CliOptions {
	filePath: string;
	mappingPath: string;
	apply: boolean;
}

export interface CliIo {
	out: (line: string) => void;
	err: (line: string) => void;
}

export type CurationActionKind = "rewrite" | "archive";

export interface CurationMapping {
	propositionId: string;
	cueId: string;
	sourceKey: string;
	oldQuestion: string;
	oldAnswer: string;
	action: CurationActionKind;
	question?: string;
	answer?: string;
	name?: string;
}

export class CurationRefused extends Error {
	readonly reasons: string[];

	constructor(reasons: string[]) {
		super(reasons.join("; "));
		this.name = "CurationRefused";
		this.reasons = reasons;
	}
}

type JsonRecord = Record<string, unknown>;

interface PlannedAction {
	index: number;
	kind: CurationActionKind;
	mapping: CurationMapping;
}

export interface CurationPlan {
	filePath: string;
	mappingPath: string;
	originalBytes: Buffer;
	originalState: JsonRecord;
	nextState: JsonRecord | null;
	actions: PlannedAction[];
	total: number;
	rewrites: number;
	archives: number;
	skipped: number;
}

export interface ApplyDeps {
	/** Test seam fired after the original is verified and before its backup. */
	beforeBackup?: () => void;
	/** Test seam fired after the backup is verified and before the final
	 * unchanged-original check and atomic replacement. */
	beforeWrite?: () => void;
}

export interface ApplyResult {
	applied: boolean;
	rewrites: number;
	archives: number;
	skipped: number;
	backupPath?: string;
}

const MAPPING_REQUIRED_KEYS = [
	"propositionId",
	"cueId",
	"sourceKey",
	"oldQuestion",
	"oldAnswer",
	"action",
] as const;
const MAPPING_OPTIONAL_KEYS = ["question", "answer", "name"] as const;
const MAPPING_KEYS = new Set<string>([...MAPPING_REQUIRED_KEYS, ...MAPPING_OPTIONAL_KEYS]);

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isTrimmedNonBlankString(value: unknown): value is string {
	return isNonBlankString(value) && value.trim() === value;
}

function decodeUtf8Strict(bytes: Buffer, label: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new CurationRefused([`${label} is not valid UTF-8`]);
	}
}

function readRegularFileBytes(file: string, label: string): Buffer {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(file);
	} catch {
		throw new CurationRefused([`${label} is missing`]);
	}
	if (!stat.isFile()) {
		throw new CurationRefused([`${label} is not a regular file`]);
	}
	try {
		return fs.readFileSync(file);
	} catch {
		throw new CurationRefused([`${label} cannot be read`]);
	}
}

function readJsonFileStrict(file: string, label: string): unknown {
	const bytes = readRegularFileBytes(file, label);
	const text = decodeUtf8Strict(bytes, label);
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new CurationRefused([`${label} is not valid JSON`]);
	}
}

export function parseArgs(argv: readonly string[]): CliOptions {
	let filePath: string | undefined;
	let mappingPath: string | undefined;
	let apply = false;
	let sawFile = false;
	let sawMapping = false;

	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		const takeValue = (flag: string): string => {
			const inline = arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : undefined;
			if (inline !== undefined) {
				if (inline.length === 0) throw new CurationRefused([`${flag} needs a path`]);
				return inline;
			}
			const next = argv[index + 1];
			if (!next || next.startsWith("--")) {
				throw new CurationRefused([`${flag} needs a path`]);
			}
			index += 1;
			return next;
		};

		if (arg === "--apply") {
			if (apply) throw new CurationRefused(["duplicate --apply"]);
			apply = true;
			continue;
		}
		if (arg === "--file" || arg.startsWith("--file=")) {
			if (sawFile) throw new CurationRefused(["duplicate --file"]);
			filePath = takeValue("--file");
			sawFile = true;
			continue;
		}
		if (arg === "--mapping" || arg.startsWith("--mapping=")) {
			if (sawMapping) throw new CurationRefused(["duplicate --mapping"]);
			mappingPath = takeValue("--mapping");
			sawMapping = true;
			continue;
		}
		throw new CurationRefused([`unknown argument: ${arg}`]);
	}

	if (!filePath) throw new CurationRefused(["--file is required"]);
	if (!mappingPath) throw new CurationRefused(["--mapping is required"]);
	if (!path.isAbsolute(filePath)) {
		throw new CurationRefused(["--file must be an absolute path"]);
	}
	if (!path.isAbsolute(mappingPath)) {
		throw new CurationRefused(["--mapping must be an absolute path"]);
	}

	// Fail early on missing/non-regular targets without reading any content.
	readRegularFileBytes(filePath, "flashcards file");
	readRegularFileBytes(mappingPath, "mapping file");

	return { filePath, mappingPath, apply };
}

export function readMappings(file: string): CurationMapping[] {
	const raw = readJsonFileStrict(file, "mapping file");
	if (!Array.isArray(raw)) {
		throw new CurationRefused(["mapping file must be a JSON array"]);
	}
	const out: CurationMapping[] = [];
	const reasons: string[] = [];
	const seenProposition = new Map<string, number>();
	const seenCue = new Map<string, number>();
	const seenSource = new Map<string, number>();

	for (let index = 0; index < raw.length; index++) {
		const entry = raw[index];
		if (!isRecord(entry)) {
			reasons.push(`mapping[${index}] must be an object`);
			continue;
		}
		let entryOk = true;
		for (const key of Object.keys(entry)) {
			if (!MAPPING_KEYS.has(key)) {
				reasons.push(`mapping[${index}] has an unknown field: ${key}`);
				entryOk = false;
			}
		}
		for (const field of MAPPING_REQUIRED_KEYS) {
			if (!Object.hasOwn(entry, field)) {
				reasons.push(`mapping[${index}].${field} is required`);
				entryOk = false;
			}
		}
		if (!entryOk) continue;

		const propositionId = entry.propositionId;
		const cueId = entry.cueId;
		const sourceKey = entry.sourceKey;
		const oldQuestion = entry.oldQuestion;
		const oldAnswer = entry.oldAnswer;
		const action = entry.action;

		if (!isTrimmedNonBlankString(propositionId)) {
			reasons.push(`mapping[${index}].propositionId must be a trimmed non-empty string`);
			entryOk = false;
		}
		if (!isTrimmedNonBlankString(cueId)) {
			reasons.push(`mapping[${index}].cueId must be a trimmed non-empty string`);
			entryOk = false;
		}
		if (!isTrimmedNonBlankString(sourceKey)) {
			reasons.push(`mapping[${index}].sourceKey must be a trimmed non-empty string`);
			entryOk = false;
		}
		if (!isNonBlankString(oldQuestion)) {
			reasons.push(`mapping[${index}].oldQuestion must be a non-empty string`);
			entryOk = false;
		}
		if (!isNonBlankString(oldAnswer)) {
			reasons.push(`mapping[${index}].oldAnswer must be a non-empty string`);
			entryOk = false;
		}
		if (action !== "rewrite" && action !== "archive") {
			reasons.push(`mapping[${index}].action must be "rewrite" or "archive"`);
			entryOk = false;
		}

		const question = entry.question;
		const answer = entry.answer;
		const name = entry.name;
		for (const [field, value] of [
			["question", question],
			["answer", answer],
			["name", name],
		] as const) {
			if (value !== undefined && !isNonBlankString(value)) {
				reasons.push(`mapping[${index}].${field} must be a non-empty string when present`);
				entryOk = false;
			}
		}
		if (action === "rewrite" && question === undefined && answer === undefined && name === undefined) {
			reasons.push(`mapping[${index}].action rewrite needs question, answer, or name`);
			entryOk = false;
		}
		if (action === "archive" && (question !== undefined || answer !== undefined || name !== undefined)) {
			reasons.push(`mapping[${index}].action archive cannot include rewrite fields`);
			entryOk = false;
		}
		if (!entryOk) continue;

		const previousProp = seenProposition.get(propositionId as string);
		if (previousProp !== undefined) {
			reasons.push(`mapping[${index}] duplicates propositionId already mapped at mapping[${previousProp}]`);
			entryOk = false;
		}
		const previousCue = seenCue.get(cueId as string);
		if (previousCue !== undefined) {
			reasons.push(`mapping[${index}] duplicates cueId already mapped at mapping[${previousCue}]`);
			entryOk = false;
		}
		const previousSource = seenSource.get(sourceKey as string);
		if (previousSource !== undefined) {
			reasons.push(`mapping[${index}] duplicates sourceKey already mapped at mapping[${previousSource}]`);
			entryOk = false;
		}
		if (!entryOk) continue;

		seenProposition.set(propositionId as string, index);
		seenCue.set(cueId as string, index);
		seenSource.set(sourceKey as string, index);
		out.push({
			propositionId: propositionId as string,
			cueId: cueId as string,
			sourceKey: sourceKey as string,
			oldQuestion: oldQuestion as string,
			oldAnswer: oldAnswer as string,
			action: action as CurationActionKind,
			...(question !== undefined ? { question: question as string } : {}),
			...(answer !== undefined ? { answer: answer as string } : {}),
			...(name !== undefined ? { name: name as string } : {}),
		});
	}
	if (reasons.length > 0) throw new CurationRefused(reasons);
	return out;
}

function validateStoreShape(raw: unknown): JsonRecord {
	const fail = (reason: string): never => {
		throw new CurationRefused([reason]);
	};
	if (!isRecord(raw)) fail("flashcards file must contain a JSON object");
	const state = raw as JsonRecord;
	if (state.version !== 1) fail("flashcards file has an unsupported version");
	if (!Number.isSafeInteger(state.revision) || (state.revision as number) < 0) {
		fail("flashcards file has an invalid revision");
	}
	if (!isRecord(state.settings)) fail("flashcards file has malformed settings");
	if (!Array.isArray(state.decks)) fail("flashcards file has no decks array");
	for (const deck of state.decks as unknown[]) {
		if (
			!isRecord(deck) ||
			typeof deck.id !== "string" ||
			!Array.isArray(deck.propositionIds) ||
			!deck.propositionIds.every((id) => typeof id === "string")
		) {
			fail("flashcards file has a malformed deck record");
		}
	}
	if (!isRecord(state.propositions)) fail("flashcards file has no propositions object");
	if (!Array.isArray(state.reviews)) fail("flashcards file has no reviews array");
	for (const review of state.reviews as unknown[]) {
		if (!isRecord(review)) fail("flashcards file has a malformed review record");
	}
	if (!Array.isArray(state.batches)) fail("flashcards file has no batches array");
	for (const batch of state.batches as unknown[]) {
		if (!isRecord(batch)) fail("flashcards file has a malformed batch record");
	}
	if (state.candidateSources !== undefined) {
		if (!Array.isArray(state.candidateSources)) {
			fail("flashcards file has malformed candidate sources");
		}
		for (const entry of state.candidateSources as unknown[]) {
			if (
				!isRecord(entry) ||
				typeof entry.sourceKey !== "string" ||
				typeof entry.propositionId !== "string" ||
				typeof entry.cueId !== "string"
			) {
				fail("flashcards file has a malformed candidate source record");
			}
		}
	}
	if (state.creationReceipts !== undefined) {
		if (!Array.isArray(state.creationReceipts)) {
			fail("flashcards file has malformed creation receipts");
		}
		for (const receipt of state.creationReceipts as unknown[]) {
			if (!isRecord(receipt) || typeof receipt.requestId !== "string") {
				fail("flashcards file has a malformed creation receipt");
			}
		}
	}
	if (state.deletionReceipts !== undefined) {
		if (!Array.isArray(state.deletionReceipts)) {
			fail("flashcards file has malformed deletion receipts");
		}
		for (const receipt of state.deletionReceipts as unknown[]) {
			if (
				!isRecord(receipt) ||
				typeof receipt.requestId !== "string" ||
				typeof receipt.hash !== "string"
			) {
				fail("flashcards file has a malformed deletion receipt");
			}
		}
	}
	if (state.fileSources !== undefined) {
		if (!isRecord(state.fileSources)) fail("flashcards file has malformed file sources");
		for (const source of Object.values(state.fileSources as JsonRecord)) {
			if (!isRecord(source) || typeof source.deckId !== "string") {
				fail("flashcards file has a malformed file source record");
			}
		}
	}
	if (state.pendingSourceRemovals !== undefined) {
		if (
			!Array.isArray(state.pendingSourceRemovals) ||
			(state.pendingSourceRemovals as unknown[]).some((id) => typeof id !== "string")
		) {
			fail("flashcards file has malformed pending source removals");
		}
	}
	return state;
}

function readStore(file: string): { bytes: Buffer; state: JsonRecord } {
	const bytes = readRegularFileBytes(file, "flashcards file");
	const text = decodeUtf8Strict(bytes, "flashcards file");
	let parsed: unknown;
	try {
		parsed = JSON.parse(text) as unknown;
	} catch {
		throw new CurationRefused(["flashcards file is not valid JSON"]);
	}
	return { bytes, state: validateStoreShape(parsed) };
}

function hasActiveBatch(state: JsonRecord): boolean {
	return (state.batches as JsonRecord[]).some((batch) => {
		const status = batch.status;
		return status === "running" || status === "cancelling";
	});
}

type OldCardInspection =
	| { ok: true; proposition: JsonRecord; cue: JsonRecord }
	| { ok: false; reasons: string[] };

function inspectOldCard(state: JsonRecord, mapping: CurationMapping): OldCardInspection {
	const reasons: string[] = [];
	const propositions = state.propositions as JsonRecord;
	if (!Object.hasOwn(propositions, mapping.propositionId)) {
		return { ok: false, reasons: ["proposition is missing"] };
	}
	const proposition = propositions[mapping.propositionId];
	if (!isRecord(proposition)) {
		return { ok: false, reasons: ["proposition is malformed"] };
	}
	if (proposition.id !== mapping.propositionId) {
		reasons.push("proposition identity does not match");
	}
	let cue: JsonRecord | null = null;
	if (!Array.isArray(proposition.cues)) {
		reasons.push("proposition cues are malformed");
	} else if (proposition.cues.length !== 1) {
		reasons.push("proposition is not a single-cue card");
	} else {
		const only = proposition.cues[0];
		if (!isRecord(only)) {
			reasons.push("card cue is malformed");
		} else {
			cue = only;
			if (cue.deleted === true) reasons.push("card is deleted");
			if (cue.id !== mapping.cueId) reasons.push("cue identity does not match");
			if (cue.sourceKey !== mapping.sourceKey) reasons.push("source key does not match");
			if (cue.question !== mapping.oldQuestion) reasons.push("old question does not match");
			if (cue.answer !== mapping.oldAnswer) reasons.push("old answer does not match");
			if (cue.latestRating !== null && cue.latestRating !== undefined) {
				reasons.push("card has been reviewed");
			}
			if (cue.lastReviewedAt !== null && cue.lastReviewedAt !== undefined) {
				reasons.push("card has been reviewed");
			}
		}
	}
	if (!Number.isSafeInteger(proposition.version) || proposition.version !== 1) {
		reasons.push("card has been revised");
	}
	if (proposition.firstReviewedAt !== null && proposition.firstReviewedAt !== undefined) {
		reasons.push("card has been reviewed");
	}
	if (proposition.learningCueId !== null && proposition.learningCueId !== undefined) {
		reasons.push("card has been reviewed");
	}
	if (!isRecord(proposition.schedule)) {
		reasons.push("schedule is malformed");
	} else {
		const schedule = proposition.schedule;
		if (schedule.state !== 0) reasons.push("card has been reviewed");
		if ((schedule.reps ?? 0) !== 0) reasons.push("card has been reviewed");
		if ((schedule.lapses ?? 0) !== 0) reasons.push("card has been reviewed");
		if (schedule.last_review !== null && schedule.last_review !== undefined) {
			reasons.push("card has been reviewed");
		}
		if ((schedule.stability ?? 0) !== 0 || (schedule.difficulty ?? 0) !== 0) {
			reasons.push("card has been reviewed");
		}
	}
	if (
		(state.reviews as JsonRecord[]).some(
			(review) =>
				review.propositionId === mapping.propositionId || review.cueId === mapping.cueId,
		)
	) {
		reasons.push("card has review history");
	}
	if (!Array.isArray(state.candidateSources)) {
		reasons.push("candidate source record is missing");
	} else {
		const matching = (state.candidateSources as JsonRecord[]).filter(
			(entry) => entry.sourceKey === mapping.sourceKey,
		);
		if (matching.length !== 1) {
			reasons.push("candidate source record does not match");
		} else {
			const entry = matching[0]!;
			if (
				entry.propositionId !== mapping.propositionId ||
				entry.cueId !== mapping.cueId
			) {
				reasons.push("candidate source record does not match");
			}
		}
	}
	if (reasons.length > 0 || !cue) {
		return { ok: false, reasons: reasons.length > 0 ? reasons : ["card is malformed"] };
	}
	return { ok: true, proposition, cue };
}

function targetQuestion(mapping: CurationMapping): string {
	return mapping.question ?? mapping.oldQuestion;
}

function targetAnswer(mapping: CurationMapping): string {
	return mapping.answer ?? mapping.oldAnswer;
}

function matchesAppliedRewrite(state: JsonRecord, mapping: CurationMapping): boolean {
	const changesSomething =
		(mapping.question !== undefined && mapping.question !== mapping.oldQuestion) ||
		(mapping.answer !== undefined && mapping.answer !== mapping.oldAnswer) ||
		mapping.name !== undefined;
	if (!changesSomething) return false;
	const propositions = state.propositions as JsonRecord;
	if (!Object.hasOwn(propositions, mapping.propositionId)) return false;
	const proposition = propositions[mapping.propositionId];
	if (!isRecord(proposition)) return false;
	if (proposition.id !== mapping.propositionId) return false;
	if (!Array.isArray(proposition.cues) || proposition.cues.length !== 1) return false;
	const cue = proposition.cues[0];
	if (!isRecord(cue) || cue.deleted === true) return false;
	if (cue.id !== mapping.cueId || cue.sourceKey !== mapping.sourceKey) return false;
	if (cue.question !== targetQuestion(mapping)) return false;
	if (cue.answer !== targetAnswer(mapping)) return false;
	if (mapping.name !== undefined && proposition.name !== mapping.name) return false;
	if (!Array.isArray(state.candidateSources)) return false;
	return (state.candidateSources as JsonRecord[]).some(
		(entry) =>
			entry.sourceKey === mapping.sourceKey &&
			entry.propositionId === mapping.propositionId &&
			entry.cueId === mapping.cueId,
	);
}

function archiveReceipt(mapping: CurationMapping): { requestId: string; hash: string } {
	const requestId = `curate-flashcards:archive:${mapping.propositionId}:${mapping.cueId}:${mapping.sourceKey}`;
	const hash = crypto
		.createHash("sha256")
		.update(
			JSON.stringify({
				action: "archive",
				propositionId: mapping.propositionId,
				cueId: mapping.cueId,
				sourceKey: mapping.sourceKey,
				oldQuestion: mapping.oldQuestion,
				oldAnswer: mapping.oldAnswer,
			}),
		)
		.digest("hex");
	return { requestId, hash };
}

function archiveReceiptStatus(
	state: JsonRecord,
	mapping: CurationMapping,
): "none" | "match" | "conflict" {
	if (!Array.isArray(state.deletionReceipts)) return "none";
	const expected = archiveReceipt(mapping);
	let found = false;
	for (const entry of state.deletionReceipts as JsonRecord[]) {
		if (entry.requestId !== expected.requestId) continue;
		found = true;
		if (entry.hash !== expected.hash) return "conflict";
	}
	return found ? "match" : "none";
}

export function planCuration(options: CliOptions): CurationPlan {
	const mappings = readMappings(options.mappingPath);
	const { bytes, state } = readStore(options.filePath);
	if (hasActiveBatch(state)) {
		throw new CurationRefused([
			"flashcards generation is active; wait for it to finish or cancel it before curating cards",
		]);
	}

	const actions: PlannedAction[] = [];
	const errors: string[] = [];
	let skipped = 0;

	for (let index = 0; index < mappings.length; index++) {
		const mapping = mappings[index]!;
		if (mapping.action === "archive") {
			const receipt = archiveReceiptStatus(state, mapping);
			const present = Object.hasOwn(state.propositions as JsonRecord, mapping.propositionId);
			if (receipt === "conflict") {
				errors.push(`mapping[${index}]: archive receipt conflicts with existing record`);
				continue;
			}
			if (receipt === "match") {
				if (present) {
					errors.push(`mapping[${index}]: archived card is still present`);
					continue;
				}
				skipped += 1;
				continue;
			}
			if (!present) {
				errors.push(`mapping[${index}]: proposition is missing`);
				continue;
			}
			const old = inspectOldCard(state, mapping);
			if (!old.ok) {
				for (const reason of old.reasons) errors.push(`mapping[${index}]: ${reason}`);
				continue;
			}
			actions.push({ index, kind: "archive", mapping });
			continue;
		}

		const old = inspectOldCard(state, mapping);
		if (old.ok) {
			const changed =
				(mapping.question !== undefined && mapping.question !== old.cue.question) ||
				(mapping.answer !== undefined && mapping.answer !== old.cue.answer) ||
				(mapping.name !== undefined && mapping.name !== old.proposition.name);
			if (!changed) {
				skipped += 1;
				continue;
			}
			actions.push({ index, kind: "rewrite", mapping });
			continue;
		}
		if (matchesAppliedRewrite(state, mapping)) {
			skipped += 1;
			continue;
		}
		for (const reason of old.reasons) errors.push(`mapping[${index}]: ${reason}`);
	}

	if (errors.length > 0) throw new CurationRefused(errors);

	if (actions.length === 0) {
		return {
			filePath: options.filePath,
			mappingPath: options.mappingPath,
			originalBytes: bytes,
			originalState: state,
			nextState: null,
			actions,
			total: mappings.length,
			rewrites: 0,
			archives: 0,
			skipped,
		};
	}

	const next = structuredClone(state);
	applyActions(next, actions);
	next.revision = (state.revision as number) + 1;

	return {
		filePath: options.filePath,
		mappingPath: options.mappingPath,
		originalBytes: bytes,
		originalState: state,
		nextState: next,
		actions,
		total: mappings.length,
		rewrites: actions.filter((action) => action.kind === "rewrite").length,
		archives: actions.filter((action) => action.kind === "archive").length,
		skipped,
	};
}

function applyActions(next: JsonRecord, actions: readonly PlannedAction[]): void {
	const propositions = next.propositions as JsonRecord;
	const decks = next.decks as JsonRecord[];
	const affectedDeckIds = new Set<string>();
	const archived: PlannedAction[] = [];

	for (const action of actions) {
		const mapping = action.mapping;
		if (action.kind === "rewrite") {
			const proposition = propositions[mapping.propositionId];
			if (!isRecord(proposition) || !Array.isArray(proposition.cues)) {
				throw new CurationRefused(["internal rewrite state changed unexpectedly"]);
			}
			const cue = proposition.cues[0];
			if (!isRecord(cue)) {
				throw new CurationRefused(["internal rewrite cue changed unexpectedly"]);
			}
			if (mapping.question !== undefined) cue.question = mapping.question;
			if (mapping.answer !== undefined) cue.answer = mapping.answer;
			if (mapping.name !== undefined) proposition.name = mapping.name;
			proposition.version = (proposition.version as number) + 1;
			continue;
		}

		archived.push(action);
		const propositionId = mapping.propositionId;
		for (const deck of decks) {
			const ids = deck.propositionIds as string[];
			if (!ids.includes(propositionId)) continue;
			affectedDeckIds.add(deck.id as string);
			deck.propositionIds = ids.filter((id) => id !== propositionId);
		}
		delete propositions[propositionId];
	}

	const remainingDecks = decks.filter(
		(deck) =>
			!affectedDeckIds.has(deck.id as string) ||
			(deck.propositionIds as string[]).length > 0,
	);
	next.decks = remainingDecks;

	if (archived.length === 0) return;

	const removedDeckIds = new Set(
		[...affectedDeckIds].filter(
			(deckId) => !remainingDecks.some((deck) => deck.id === deckId),
		),
	);
	const archivedPropositions = new Set(archived.map((action) => action.mapping.propositionId));
	const archivedCues = new Set(archived.map((action) => action.mapping.cueId));
	const archivedSources = new Set(archived.map((action) => action.mapping.sourceKey));

	if (Array.isArray(next.candidateSources)) {
		const remaining = (next.candidateSources as JsonRecord[]).filter(
			(entry) =>
				!archivedCues.has(entry.cueId as string) &&
				!archivedPropositions.has(entry.propositionId as string) &&
				!archivedSources.has(entry.sourceKey as string),
		);
		if (remaining.length > 0) next.candidateSources = remaining;
		else delete next.candidateSources;
	}

	const receipts = Array.isArray(next.deletionReceipts)
		? [...(next.deletionReceipts as JsonRecord[])]
		: [];
	for (const action of archived) {
		const receipt = archiveReceipt(action.mapping);
		if (!receipts.some((entry) => entry.requestId === receipt.requestId)) {
			receipts.push(receipt);
		}
	}
	next.deletionReceipts = receipts;

	if (removedDeckIds.size > 0 && isRecord(next.fileSources)) {
		const fileSources = next.fileSources;
		let pending: string[] | null = Array.isArray(next.pendingSourceRemovals)
			? [...(next.pendingSourceRemovals as string[])]
			: null;
		let pendingAdded = false;
		for (const [id, source] of Object.entries(fileSources)) {
			if (!isRecord(source)) continue;
			const deckId = source.deckId;
			if (typeof deckId !== "string" || !removedDeckIds.has(deckId)) continue;
			delete fileSources[id];
			pending ??= [];
			if (!pending.includes(id)) {
				pending.push(id);
				pendingAdded = true;
			}
		}
		if (pendingAdded) next.pendingSourceRemovals = pending;
	}
}

function assertBytesUnchanged(file: string, expected: Buffer, reason: string): void {
	let current: Buffer;
	try {
		current = fs.readFileSync(file);
	} catch {
		throw new CurationRefused([reason]);
	}
	if (!current.equals(expected)) throw new CurationRefused([reason]);
}

function writeUniqueBackup(file: string, bytes: Buffer): string {
	const dir = path.dirname(file);
	const base = path.basename(file);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	for (let attempt = 0; attempt < 32; attempt++) {
		const suffix = crypto.randomBytes(6).toString("hex");
		const backupPath = path.join(
			dir,
			`${base}.curate-flashcards-${stamp}-${process.pid}-${suffix}.bak`,
		);
		let fd: number;
		try {
			fd = fs.openSync(
				backupPath,
				fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
				0o600,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw new CurationRefused(["could not create a unique flashcards backup"]);
		}
		try {
			fs.writeFileSync(fd, bytes);
			fs.fsyncSync(fd);
		} catch {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore close failure after a failed write
			}
			try {
				fs.unlinkSync(backupPath);
			} catch {
				// ignore cleanup failure
			}
			throw new CurationRefused(["could not write the flashcards backup"]);
		}
		fs.closeSync(fd);
		return backupPath;
	}
	throw new CurationRefused(["could not allocate a unique flashcards backup name"]);
}

function verifyBackup(backupPath: string, original: Buffer): void {
	let bytes: Buffer;
	try {
		bytes = fs.readFileSync(backupPath);
	} catch {
		throw new CurationRefused(["flashcards backup could not be verified"]);
	}
	if (!bytes.equals(original)) {
		throw new CurationRefused(["flashcards backup does not match the original file"]);
	}
}

export function applyCuration(plan: CurationPlan, deps: ApplyDeps = {}): ApplyResult {
	if (!plan.nextState) {
		return {
			applied: false,
			rewrites: 0,
			archives: 0,
			skipped: plan.skipped,
		};
	}
	const file = plan.filePath;
	const original = plan.originalBytes;

	assertBytesUnchanged(file, original, "flashcards file changed before backup");
	deps.beforeBackup?.();
	assertBytesUnchanged(file, original, "flashcards file changed before backup");

	const backupPath = writeUniqueBackup(file, original);
	let replaceDone = false;
	try {
		verifyBackup(backupPath, original);
		deps.beforeWrite?.();
		assertBytesUnchanged(file, original, "flashcards file changed before write");

		const nextText = JSON.stringify(plan.nextState);
		const expected = Buffer.from(nextText, "utf8");
		writeFileAtomicSync(file, nextText, { mode: 0o600 });
		replaceDone = true;
		const after = readRegularFileBytes(file, "flashcards file");
		if (!after.equals(expected)) {
			throw new CurationRefused(["flashcards file did not match the intended update"]);
		}
	} catch (error) {
		let restored = false;
		if (replaceDone) {
			try {
				writeFileAtomicSync(file, original.toString("utf8"), { mode: 0o600 });
				restored = true;
			} catch {
				// keep the verified backup if automatic restoration fails
			}
		}
		if (!replaceDone || restored) {
			try {
				fs.unlinkSync(backupPath);
			} catch {
				// The refusal stands even if the unapplied backup cannot be removed.
			}
		}
		throw error;
	}

	return {
		applied: true,
		rewrites: plan.rewrites,
		archives: plan.archives,
		skipped: plan.skipped,
		backupPath,
	};
}

export function main(
	argv: readonly string[],
	io: CliIo = {
		out: (line) => console.log(line),
		err: (line) => console.error(line),
	},
): number {
	let options: CliOptions;
	let plan: CurationPlan;
	try {
		options = parseArgs(argv);
		plan = planCuration(options);
	} catch (error) {
		const reasons =
			error instanceof CurationRefused ? error.reasons : ["curation refused"];
		for (const reason of reasons) io.err(`refused: ${reason}`);
		return 1;
	}

	if (!options.apply) {
		io.out(`mappings: ${plan.total}`);
		io.out(`would rewrite: ${plan.rewrites}`);
		io.out(`would archive: ${plan.archives}`);
		io.out(`skipped: ${plan.skipped}`);
		io.out("dry run: no changes written");
		return 0;
	}

	try {
		const result = applyCuration(plan);
		io.out(`mappings: ${plan.total}`);
		io.out(`rewritten: ${result.rewrites}`);
		io.out(`archived: ${result.archives}`);
		io.out(`skipped: ${result.skipped}`);
		if (result.backupPath) io.out(`backup: ${result.backupPath}`);
		else io.out("no changes written");
		if (result.applied) io.out("applied");
		return 0;
	} catch (error) {
		const reasons =
			error instanceof CurationRefused
				? error.reasons
				: ["apply refused; original file was not replaced"];
		for (const reason of reasons) io.err(`refused: ${reason}`);
		return 1;
	}
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("curate-flashcards.ts") || entry.endsWith("curate-flashcards.js")) {
	process.exitCode = main(process.argv.slice(2));
}
