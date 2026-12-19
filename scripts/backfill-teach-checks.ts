/**
 * Audited, explicit teaching-check evidence backfill CLI.
 *
 * The owner supplies an explicit JSON mapping array:
 *   { chatId, courseId, toolCallId, nodeId }[]
 * after reviewing the real quiz. Nothing is inferred from plan slugs, names,
 * titles, or graph-context guesses: every mapping is checked against the exact
 * original clean quiz call/result pair in that one chat record, the session's
 * scope, and the curriculum/graph membership of the mapped node.
 *
 * Usage (dry run by default):
 *   node --import tsx scripts/backfill-teach-checks.ts \
 *     --data-dir /abs/data --mapping /abs/mapping.json [--apply]
 *
 * Only `--data-dir` subtree files are read: the mapped chat records, the
 * curriculum course/chapter records, graph nodes/tombstones, and the epistemic
 * ledger plus its archive shards. Settings and unrelated chats are never read.
 * Nothing is imported from the server composition root, so no app startup or
 * initialization side effects run.
 *
 * `--apply` appends only to `epistemic/events.jsonl`, after writing an exact,
 * uniquely named backup of its current bytes and verifying both the backup and
 * the original ledger before appending. Existing event ids (including ids in
 * archived shards) are skipped idempotently. No student text is printed.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { quizConfidence } from "../src/core/epistemic/quiz-confidence.ts";
import { createTombstoneChainResolver } from "../src/core/hypergraph/tombstones.ts";

/** Same literal as core/native-messages.ts; duplicated here to keep this
 *  standalone CLI free of the agent/runtime module graph. */
const INTERRUPTED_TEXT =
	"The question was interrupted — the learner never answered; continue without holding a result for it.";

export interface TeachCheckMapping {
	chatId: string;
	courseId: string;
	toolCallId: string;
	nodeId: string;
}

export interface CliOptions {
	dataDir: string;
	mappingPath: string;
	apply: boolean;
}

export interface CliIo {
	out: (line: string) => void;
	err: (line: string) => void;
}

export class BackfillRefused extends Error {
	readonly reasons: string[];

	constructor(reasons: string[]) {
		super(reasons.join("; "));
		this.name = "BackfillRefused";
		this.reasons = reasons;
	}
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function decodeUtf8Strict(bytes: Buffer, label: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new BackfillRefused([`${label} is not valid UTF-8`]);
	}
}

function readRegularFileBytes(file: string, label: string): Buffer {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(file);
	} catch {
		throw new BackfillRefused([`${label} is missing`]);
	}
	if (!stat.isFile()) {
		throw new BackfillRefused([`${label} is not a regular file`]);
	}
	try {
		return fs.readFileSync(file);
	} catch {
		throw new BackfillRefused([`${label} cannot be read`]);
	}
}

function readJsonFileStrict(file: string, label: string): unknown {
	const raw = decodeUtf8Strict(readRegularFileBytes(file, label), label);
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		throw new BackfillRefused([`${label} is not valid JSON`]);
	}
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	const entries = Object.entries(value as JsonRecord)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
}

export function parseArgs(argv: readonly string[]): CliOptions {
	let dataDir: string | undefined;
	let mappingPath: string | undefined;
	let apply = false;
	let sawDataDir = false;
	let sawMapping = false;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		const takeValue = (flag: string): string => {
			const inline = arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : undefined;
			if (inline !== undefined) return inline;
			const next = argv[i + 1];
			if (!next || next.startsWith("--")) {
				throw new BackfillRefused([`${flag} needs a path`]);
			}
			i += 1;
			return next;
		};
		if (arg === "--apply") {
			if (apply) throw new BackfillRefused(["duplicate --apply"]);
			apply = true;
			continue;
		}
		if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
			if (sawDataDir) throw new BackfillRefused(["duplicate --data-dir"]);
			dataDir = takeValue("--data-dir");
			sawDataDir = true;
			continue;
		}
		if (arg === "--mapping" || arg.startsWith("--mapping=")) {
			if (sawMapping) throw new BackfillRefused(["duplicate --mapping"]);
			mappingPath = takeValue("--mapping");
			sawMapping = true;
			continue;
		}
		throw new BackfillRefused([`unknown argument: ${arg}`]);
	}
	if (!dataDir) throw new BackfillRefused(["--data-dir is required"]);
	if (!mappingPath) throw new BackfillRefused(["--mapping is required"]);

	const resolvedData = path.resolve(dataDir);
	let stat: fs.Stats;
	try {
		stat = fs.statSync(resolvedData);
	} catch {
		throw new BackfillRefused(["--data-dir does not exist"]);
	}
	if (!stat.isDirectory()) throw new BackfillRefused(["--data-dir is not a directory"]);

	const resolvedMapping = path.resolve(mappingPath);
	return { dataDir: resolvedData, mappingPath: resolvedMapping, apply };
}

export function readMappings(file: string): TeachCheckMapping[] {
	const raw = readJsonFileStrict(file, "mapping file");
	if (!Array.isArray(raw)) {
		throw new BackfillRefused(["mapping file must be a JSON array"]);
	}
	const out: TeachCheckMapping[] = [];
	const reasons: string[] = [];
	const expectedKeys = ["chatId", "courseId", "nodeId", "toolCallId"];
	for (let index = 0; index < raw.length; index++) {
		const entry = raw[index];
		if (!isRecord(entry)) {
			reasons.push(`mapping[${index}] must be an object`);
			continue;
		}
		const keys = Object.keys(entry).sort();
		if (
			keys.length !== expectedKeys.length ||
			keys.some((key, i) => key !== expectedKeys[i])
		) {
			reasons.push(
				`mapping[${index}] must contain exactly chatId, courseId, toolCallId, nodeId`,
			);
			continue;
		}
		const fields = ["chatId", "courseId", "toolCallId", "nodeId"] as const;
		let ok = true;
		for (const field of fields) {
			const value = entry[field];
			if (!isNonEmptyString(value) || value.trim() !== value) {
				reasons.push(`mapping[${index}].${field} must be a non-empty trimmed string`);
				ok = false;
			}
		}
		if (!ok) continue;
		const mapping: TeachCheckMapping = {
			chatId: entry.chatId as string,
			courseId: entry.courseId as string,
			toolCallId: entry.toolCallId as string,
			nodeId: entry.nodeId as string,
		};
		if (!/^[A-Za-z0-9_-]+$/.test(mapping.chatId)) {
			reasons.push(`mapping[${index}].chatId has an unsafe identifier`);
			continue;
		}
		out.push(mapping);
	}
	if (reasons.length > 0) throw new BackfillRefused(reasons);

	const seenSources = new Map<string, number>();
	for (let index = 0; index < out.length; index++) {
		const mapping = out[index]!;
		const sourceKey = `${mapping.chatId}:${mapping.toolCallId}`;
		const previous = seenSources.get(sourceKey);
		if (previous !== undefined) {
			throw new BackfillRefused([
				`mapping[${index}] duplicates the quiz source already mapped at mapping[${previous}]`,
			]);
		}
		seenSources.set(sourceKey, index);
	}
	return out;
}

interface ParsedLedger {
	eventsPath: string;
	originalBytes: Buffer;
	existingById: Map<string, string>;
}

function parseLedgerText(text: string, label: string, into: Map<string, string>): void {
	const lines = text.split("\n");
	for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
		const line = lines[lineIndex]!;
		if (line.trim().length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line) as unknown;
		} catch {
			throw new BackfillRefused([`${label} has a malformed JSON line`]);
		}
		if (!isRecord(parsed) || !isNonEmptyString(parsed.eventId)) {
			throw new BackfillRefused([`${label} has a malformed event record`]);
		}
		const canonical = stableJson(parsed);
		const previous = into.get(parsed.eventId);
		if (previous !== undefined && previous !== canonical) {
			throw new BackfillRefused([
				`${label} has contradictory duplicate eventId records`,
			]);
		}
		into.set(parsed.eventId, canonical);
	}
}

export function readLedger(dataDir: string): ParsedLedger {
	const epistemicDir = path.join(dataDir, "epistemic");
	const eventsPath = path.join(epistemicDir, "events.jsonl");
	const originalBytes = readRegularFileBytes(eventsPath, "events.jsonl");
	let dirStat: fs.Stats;
	try {
		dirStat = fs.lstatSync(epistemicDir);
	} catch {
		throw new BackfillRefused(["epistemic directory is missing"]);
	}
	if (!dirStat.isDirectory()) {
		throw new BackfillRefused(["epistemic path is not a directory"]);
	}

	const existingById = new Map<string, string>();
	parseLedgerText(
		decodeUtf8Strict(originalBytes, "events.jsonl"),
		"events.jsonl",
		existingById,
	);

	let entries: string[];
	try {
		entries = fs.readdirSync(epistemicDir);
	} catch {
		throw new BackfillRefused(["epistemic directory cannot be read"]);
	}
	const archiveNames = entries
		.filter((name) => name.startsWith("events-archive-") && name.endsWith(".jsonl"))
		.sort();
	for (const name of archiveNames) {
		const bytes = readRegularFileBytes(
			path.join(epistemicDir, name),
			`archive ${name}`,
		);
		parseLedgerText(
			decodeUtf8Strict(bytes, `archive ${name}`),
			`archive ${name}`,
			existingById,
		);
	}
	return { eventsPath, originalBytes, existingById };
}

interface ParsedCourses {
	courses: JsonRecord[];
	chapters: Array<JsonRecord & { chapterId: string; courseId: string; nodeIds: string[] }>;
	coursesById: Map<string, JsonRecord>;
}

function readCurriculum(dataDir: string): ParsedCourses {
	const parsed = readJsonFileStrict(
		path.join(dataDir, "curriculum", "courses.json"),
		"curriculum/courses.json",
	);
	if (!isRecord(parsed) || !Array.isArray(parsed.courses)) {
		throw new BackfillRefused(["curriculum/courses.json has no courses array"]);
	}
	if (parsed.chapters !== undefined && !Array.isArray(parsed.chapters)) {
		throw new BackfillRefused(["curriculum/courses.json has malformed chapters"]);
	}
	const courses: JsonRecord[] = [];
	const coursesById = new Map<string, JsonRecord>();
	for (const rawCourse of parsed.courses) {
		if (!isRecord(rawCourse) || !isNonEmptyString(rawCourse.courseId)) {
			throw new BackfillRefused(["curriculum/courses.json has a malformed course"]);
		}
		courses.push(rawCourse);
		coursesById.set(rawCourse.courseId, rawCourse);
	}
	const chapters: ParsedCourses["chapters"] = [];
	for (const rawChapter of (parsed.chapters as unknown[] | undefined) ?? []) {
		if (
			!isRecord(rawChapter) ||
			!isNonEmptyString(rawChapter.chapterId) ||
			!isNonEmptyString(rawChapter.courseId) ||
			!Array.isArray(rawChapter.nodeIds) ||
			!rawChapter.nodeIds.every((id) => typeof id === "string")
		) {
			throw new BackfillRefused(["curriculum/courses.json has a malformed chapter"]);
		}
		chapters.push({
			...rawChapter,
			chapterId: rawChapter.chapterId,
			courseId: rawChapter.courseId,
			nodeIds: [...(rawChapter.nodeIds as string[])],
		});
	}
	return { courses, chapters, coursesById };
}

interface ParsedNode {
	id: string;
	name: string;
	statement: string;
	courseIds: string[];
	aliases: string[];
	provenance: unknown[];
	createdAt: string;
}

interface ParsedGraph {
	nodes: ParsedNode[];
	nodesById: Map<string, ParsedNode>;
	tombstones: unknown[];
	resolveId: (id: string) => string;
}

function parseJsonlStrict(file: string, label: string, allowMissing: boolean): unknown[] {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(file);
	} catch {
		if (allowMissing) return [];
		throw new BackfillRefused([`${label} is missing`]);
	}
	if (!stat.isFile()) throw new BackfillRefused([`${label} is not a regular file`]);
	const text = decodeUtf8Strict(readRegularFileBytes(file, label), label);
	const out: unknown[] = [];
	for (const line of text.split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			out.push(JSON.parse(line) as unknown);
		} catch {
			throw new BackfillRefused([`${label} has a malformed JSON line`]);
		}
	}
	return out;
}

function isTombstoneEntry(value: unknown): boolean {
	if (!isRecord(value) || !isNonEmptyString(value.id) || !isNonEmptyString(value.kind) || !isNonEmptyString(value.createdAt)) {
		return false;
	}
	if (value.kind === "merge_into") {
		return (
			Array.isArray(value.fromIds) &&
			value.fromIds.every((id) => typeof id === "string") &&
			isNonEmptyString(value.toId) &&
			typeof value.reason === "string"
		);
	}
	if (value.kind === "split_into") {
		return (
			isNonEmptyString(value.fromId) &&
			isNonEmptyString(value.coreId) &&
			isNonEmptyString(value.deltaId) &&
			typeof value.reason === "string"
		);
	}
	if (value.kind === "regime_narrowed") {
		return (
			isNonEmptyString(value.nodeId) &&
			Array.isArray(value.addedRegimes) &&
			value.addedRegimes.every((regime) => typeof regime === "string")
		);
	}
	return false;
}

function readGraph(dataDir: string): ParsedGraph {
	const rawNodes = parseJsonlStrict(
		path.join(dataDir, "graph", "nodes.jsonl"),
		"graph/nodes.jsonl",
		false,
	);
	const nodesById = new Map<string, ParsedNode>();
	for (const rawNode of rawNodes) {
		if (
			!isRecord(rawNode) ||
			!isNonEmptyString(rawNode.id) ||
			(rawNode.name !== undefined && typeof rawNode.name !== "string") ||
			(rawNode.statement !== undefined && typeof rawNode.statement !== "string")
		) {
			throw new BackfillRefused(["graph/nodes.jsonl has a malformed node record"]);
		}
		if (rawNode.courseIds !== undefined && (!Array.isArray(rawNode.courseIds) || !rawNode.courseIds.every((id) => typeof id === "string"))) {
			throw new BackfillRefused(["graph/nodes.jsonl has a malformed node course list"]);
		}
		const courseIds = Array.isArray(rawNode.courseIds) ? (rawNode.courseIds as string[]) : [];
		const existing = nodesById.get(rawNode.id);
		if (existing) {
			for (const courseId of courseIds) {
				if (!existing.courseIds.includes(courseId)) existing.courseIds.push(courseId);
			}
			continue;
		}
		nodesById.set(rawNode.id, {
			id: rawNode.id,
			name: typeof rawNode.name === "string" ? rawNode.name : "",
			statement: typeof rawNode.statement === "string" ? rawNode.statement : "",
			courseIds: [...courseIds],
			aliases: Array.isArray(rawNode.aliases)
				? (rawNode.aliases as unknown[]).filter((a): a is string => typeof a === "string")
				: [],
			provenance: Array.isArray(rawNode.provenance) ? rawNode.provenance : [],
			createdAt: typeof rawNode.createdAt === "string" ? rawNode.createdAt : "",
		});
	}

	const rawTombstones = parseJsonlStrict(
		path.join(dataDir, "graph", "tombstones.jsonl"),
		"graph/tombstones.jsonl",
		true,
	);
	if (!rawTombstones.every(isTombstoneEntry)) {
		throw new BackfillRefused(["graph/tombstones.jsonl has a malformed tombstone record"]);
	}
	const tombstones = rawTombstones;
	const resolver = createTombstoneChainResolver(
		tombstones as unknown as Parameters<typeof createTombstoneChainResolver>[0],
	);
	return {
		nodes: [...nodesById.values()],
		nodesById,
		tombstones,
		resolveId: (id: string) => resolver(id),
	};
}

interface ParsedChat {
	raw: JsonRecord;
	messages: JsonRecord[];
}

function readChat(dataDir: string, chatId: string): ParsedChat {
	if (!/^[A-Za-z0-9_-]+$/.test(chatId)) {
		throw new BackfillRefused(["unsafe chat identifier"]);
	}
	const file = path.join(dataDir, "chats", `${chatId}.json`);
	const parsed = readJsonFileStrict(file, "chat record");
	if (!isRecord(parsed)) throw new BackfillRefused(["chat record is malformed"]);
	if (parsed.id !== chatId) throw new BackfillRefused(["chat record identity mismatch"]);
	if (!Array.isArray(parsed.messages)) {
		throw new BackfillRefused(["chat record transcript is malformed"]);
	}
	if (!parsed.messages.every(isRecord)) {
		throw new BackfillRefused(["chat record has a malformed message"]);
	}
	if (parsed.kind !== undefined && parsed.kind !== "teach") {
		throw new BackfillRefused(["chat is not a teaching session"]);
	}
	if (parsed.learningContext !== undefined && !isRecord(parsed.learningContext)) {
		throw new BackfillRefused(["chat learning context is malformed"]);
	}
	return { raw: parsed, messages: parsed.messages as JsonRecord[] };
}

interface CleanQuizPair {
	assistant: JsonRecord;
	callBlock: JsonRecord;
	result: JsonRecord;
	args: JsonRecord;
	details: JsonRecord;
}

function isSyntheticAssistant(assistant: JsonRecord, callId: string): boolean {
	if (callId.startsWith("call_conc_")) return true;
	if (assistant.provider === "synthetic") return true;
	if (typeof assistant.model === "string" && assistant.model.startsWith("synthetic-")) {
		return true;
	}
	return false;
}

function resultIsInterrupted(result: JsonRecord): boolean {
	if (!Array.isArray(result.content)) return false;
	for (const block of result.content) {
		if (isRecord(block) && block.type === "text" && block.text === INTERRUPTED_TEXT) {
			return true;
		}
	}
	return false;
}

function extractCleanQuizPair(messages: JsonRecord[], toolCallId: string): CleanQuizPair {
	type CallOccurrence = {
		assistantIndex: number;
		assistant: JsonRecord;
		block: JsonRecord;
	};
	type ResultOccurrence = { index: number; result: JsonRecord };
	const calls: CallOccurrence[] = [];
	const results: ResultOccurrence[] = [];

	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (
					isRecord(block) &&
					block.type === "toolCall" &&
					block.id === toolCallId
				) {
					calls.push({ assistantIndex: index, assistant: message, block });
				}
			}
		}
		if (message.role === "toolResult" && message.toolCallId === toolCallId) {
			results.push({ index, result: message });
		}
	}

	if (calls.length === 0) throw new BackfillRefused(["quiz tool call not found"]);
	if (calls.length > 1) throw new BackfillRefused(["duplicate quiz tool call source"]);
	if (results.length === 0) throw new BackfillRefused(["quiz tool result not found"]);
	if (results.length > 1) throw new BackfillRefused(["duplicate quiz tool result source"]);

	const call = calls[0]!;
	const resultOccurrence = results[0]!;
	if (call.assistantIndex >= resultOccurrence.index) {
		throw new BackfillRefused(["quiz tool result precedes its call"]);
	}
	if (call.block.name !== "quiz") {
		throw new BackfillRefused(["mapped tool call is not a quiz"]);
	}
	if (isSyntheticAssistant(call.assistant, toolCallId)) {
		throw new BackfillRefused(["quiz call is synthetic"]);
	}
	if (
		call.assistant.stopReason === "error" ||
		call.assistant.stopReason === "aborted"
	) {
		throw new BackfillRefused(["quiz call belongs to a failed or aborted turn"]);
	}
	if (!isRecord(call.block.arguments)) {
		throw new BackfillRefused(["quiz call arguments are malformed"]);
	}
	if (!isNonEmptyString(call.block.arguments.nodeId)) {
		throw new BackfillRefused(["quiz call has no original plan node id"]);
	}

	const result = resultOccurrence.result;
	if (result.toolName !== "quiz") {
		throw new BackfillRefused(["quiz tool result names a different tool"]);
	}
	if (result.isError) {
		throw new BackfillRefused(["quiz tool result is an error"]);
	}
	if (resultIsInterrupted(result)) {
		throw new BackfillRefused(["quiz tool result was interrupted"]);
	}
	if (!isRecord(result.details)) {
		throw new BackfillRefused(["quiz tool result has no answer details"]);
	}
	const details = result.details;
	if (details.dismissed === true) {
		throw new BackfillRefused(["quiz answer was dismissed"]);
	}
	if (details.questionRecovery === true) {
		throw new BackfillRefused(["quiz answer is a recovery placeholder"]);
	}
	if (details.kind !== undefined && details.kind !== "quiz") {
		throw new BackfillRefused(["answer details are not a quiz"]);
	}
	if (details.tool !== undefined && details.tool !== "quiz") {
		throw new BackfillRefused(["answer details name a different tool"]);
	}
	if (details.dontKnow !== undefined && typeof details.dontKnow !== "boolean") {
		throw new BackfillRefused(["answer dontKnow flag is malformed"]);
	}
	if (details.correct !== undefined && typeof details.correct !== "boolean") {
		throw new BackfillRefused(["answer correctness flag is malformed"]);
	}
	const dontKnow = details.dontKnow === true;
	if (!dontKnow && typeof details.correct !== "boolean") {
		throw new BackfillRefused(["quiz answer has no graded correctness"]);
	}
	if (dontKnow && details.correct === true) {
		throw new BackfillRefused(["quiz answer contradicts dontKnow with correct"]);
	}
	if (
		details.answeredAt !== undefined &&
		details.answeredAt !== null &&
		typeof details.answeredAt !== "string"
	) {
		throw new BackfillRefused(["quiz answeredAt is malformed"]);
	}
	if (
		typeof details.answeredAt === "string" &&
		details.answeredAt.trim().length > 0 &&
		!Number.isFinite(Date.parse(details.answeredAt))
	) {
		throw new BackfillRefused(["quiz answeredAt is not a valid timestamp"]);
	}

	return {
		assistant: call.assistant,
		callBlock: call.block,
		result,
		args: call.block.arguments,
		details,
	};
}

function chapterNodeIdsResolved(
	chapter: { nodeIds: string[] },
	resolveId: (id: string) => string,
): Set<string> {
	return new Set(chapter.nodeIds.map((id) => resolveId(id)));
}

function graphContextPickIds(messages: JsonRecord[]): string[] {
	const ids: string[] = [];
	for (const message of messages) {
		if (message.role !== "custom" || message.customType !== "graph-context") continue;
		const details = message.details;
		if (!isRecord(details) || !Array.isArray(details.propositions)) continue;
		for (const item of details.propositions) {
			if (!isRecord(item) || !isNonEmptyString(item.id)) continue;
			const id = item.id.trim();
			if (!ids.includes(id)) ids.push(id);
		}
	}
	return ids;
}

function resolvedIdSet(ids: readonly string[], resolveId: (id: string) => string): Set<string> {
	return new Set(ids.filter(isNonEmptyString).map((id) => resolveId(id.trim())));
}

function validateMappingContext(
	mapping: TeachCheckMapping,
	chat: ParsedChat,
	graph: ParsedGraph,
	curriculum: ParsedCourses,
	check: (reason: string) => never,
): void {
	const context = chat.raw.learningContext;
	if (!isRecord(context)) throw check("chat has no learning context");
	if (context.courseId !== mapping.courseId) {
		throw check("mapping course does not match the chat scope");
	}
	if (!curriculum.coursesById.has(mapping.courseId)) {
		throw check("mapped course is not in the curriculum");
	}
	if (
		context.chapterId !== undefined &&
		(!isNonEmptyString(context.chapterId) || context.chapterId.trim() !== context.chapterId)
	) {
		throw check("chat chapter is malformed");
	}
	if (
		context.targetNodeIds !== undefined &&
		(!Array.isArray(context.targetNodeIds) ||
			!context.targetNodeIds.every((id) => typeof id === "string"))
	) {
		throw check("chat target node list is malformed");
	}
	const source = context.source;
	if (
		source !== undefined &&
		source !== "material" &&
		source !== "chapter" &&
		source !== "nodes" &&
		source !== "course"
	) {
		throw check("chat scope source is malformed");
	}
	if (source === "material") {
		throw check("material-only session has no graph evidence targets");
	}

	const mappedNode = graph.nodesById.get(mapping.nodeId);
	if (!mappedNode) throw check("mapped node is not in the graph");
	if (graph.resolveId(mapping.nodeId) !== mapping.nodeId) {
		throw check("mapped node is retired by a tombstone");
	}

	let chapter: ParsedCourses["chapters"][number] | undefined;
	if (typeof context.chapterId === "string") {
		chapter = curriculum.chapters.find(
			(candidate) =>
				candidate.chapterId === context.chapterId &&
				candidate.courseId === mapping.courseId,
		);
		if (!chapter) throw check("chat chapter is not in the mapped course");
		if (!chapterNodeIdsResolved(chapter, graph.resolveId).has(mapping.nodeId)) {
			throw check("mapped node is not in the chat chapter");
		}
	}

	const courseMember =
		mappedNode.courseIds.includes(mapping.courseId) ||
		curriculum.chapters.some(
			(candidate) =>
				candidate.courseId === mapping.courseId &&
				chapterNodeIdsResolved(candidate, graph.resolveId).has(mapping.nodeId),
		);
	if (!courseMember) throw check("mapped node is not a member of the mapped course");

	const rawPicks = graphContextPickIds(chat.messages);
	const targetIds = Array.isArray(context.targetNodeIds)
		? (context.targetNodeIds as string[])
		: undefined;
	const effectiveSource =
		source === "chapter" || (!source && typeof context.chapterId === "string")
			? "chapter"
			: source === "nodes"
				? "nodes"
				: source === "course"
					? "course"
					: source === undefined
						? "course"
						: null;
	if (!effectiveSource) throw check("chat scope source is not supported");

	if (effectiveSource === "chapter") {
		if (!chapter) throw check("chapter-scoped chat has no chapter");
		const rawIds =
			targetIds !== undefined
				? targetIds
				: rawPicks.length > 0
					? rawPicks
					: chapter.nodeIds;
		if (!resolvedIdSet(rawIds, graph.resolveId).has(mapping.nodeId)) {
			throw check("mapped node is outside the chat chapter targets");
		}
		return;
	}

	if (effectiveSource === "nodes") {
		const explicitIds = targetIds !== undefined ? targetIds : rawPicks;
		if (!resolvedIdSet(explicitIds, graph.resolveId).has(mapping.nodeId)) {
			throw check("mapped node is outside the chat explicit node targets");
		}
		return;
	}

	const explicitTargets =
		targetIds !== undefined && targetIds.length > 0
			? targetIds
			: rawPicks.length > 0
				? rawPicks
				: null;
	if (
		explicitTargets !== null &&
		!resolvedIdSet(explicitTargets, graph.resolveId).has(mapping.nodeId)
	) {
		throw check("mapped node is outside the chat course targets");
	}
}

function resolveTimestamp(details: JsonRecord, result: JsonRecord, assistant: JsonRecord): string {
	if (typeof details.answeredAt === "string" && details.answeredAt.trim().length > 0) {
		return details.answeredAt;
	}
	const candidates = [result.timestamp, assistant.timestamp];
	for (const timestamp of candidates) {
		if (
			typeof timestamp === "number" &&
			Number.isFinite(timestamp) &&
			timestamp > 0
		) {
			return new Date(timestamp).toISOString();
		}
		if (
			typeof timestamp === "string" &&
			timestamp.trim().length > 0 &&
			Number.isFinite(Date.parse(timestamp))
		) {
			return timestamp;
		}
	}
	throw new BackfillRefused(["quiz has no answeredAt or tool timestamp"]);
}

interface PlanContext {
	dataDir: string;
	ledger: ParsedLedger;
	curriculum: ParsedCourses;
	graph: ParsedGraph;
	chats: Map<string, ParsedChat>;
}

function planMapping(
	mapping: TeachCheckMapping,
	ctx: PlanContext,
): { event: Record<string, unknown>; existing: boolean } {
	const check = (reason: string): never => {
		throw new BackfillRefused([reason]);
	};

	let chat = ctx.chats.get(mapping.chatId);
	if (!chat) {
		try {
			chat = readChat(ctx.dataDir, mapping.chatId);
		} catch (err) {
			if (err instanceof BackfillRefused) throw new BackfillRefused(err.reasons);
			throw new BackfillRefused(["chat record cannot be read"]);
		}
		ctx.chats.set(mapping.chatId, chat);
	}

	const pair = extractCleanQuizPair(chat.messages, mapping.toolCallId);
	validateMappingContext(mapping, chat, ctx.graph, ctx.curriculum, check);

	const dontKnow = pair.details.dontKnow === true;
	const correct = pair.details.correct === true;
	const status = dontKnow || !correct ? "failed" : "demonstrated";
	const qType = typeof pair.args.type === "string" ? pair.args.type : "";
	const tierEvaluated = qType === "predict" || qType === "apply" ? 2 : 1;
	const confidence = dontKnow ? undefined : quizConfidence(pair.details.confidence);
	const timestamp = resolveTimestamp(pair.details, pair.result, pair.assistant);
	const eventId = `${mapping.chatId}:${mapping.toolCallId}:${mapping.nodeId}`;

	if (!ctx.ledger.existingById.has(eventId)) {
		const sourcePrefix = `${mapping.chatId}:${mapping.toolCallId}:`;
		for (const existingId of ctx.ledger.existingById.keys()) {
			if (existingId.startsWith(sourcePrefix) && existingId !== eventId) {
				check("existing ledger evidence records this quiz source for another node");
			}
		}
	}

	const event: Record<string, unknown> = {
		eventId,
		timestamp,
		courseId: mapping.courseId,
		sourceKind: "teach_check",
		nodeId: mapping.nodeId,
		status,
		...(status === "failed"
			? { errorKind: dontKnow ? "cue_miss" : "structural" }
			: {}),
		tierEvaluated,
		directAttempt: !dontKnow,
		hintRung: 0,
		...(confidence !== undefined ? { confidence } : {}),
	};
	return { event, existing: ctx.ledger.existingById.has(eventId) };
}

interface PlanResult {
	ledger: ParsedLedger;
	newEvents: Array<Record<string, unknown>>;
	skippedExisting: number;
	total: number;
}

export function planBackfill(options: CliOptions): PlanResult {
	const mappings = readMappings(options.mappingPath);
	if (mappings.length === 0) {
		return {
			ledger: {
				eventsPath: path.join(options.dataDir, "epistemic", "events.jsonl"),
				originalBytes: Buffer.alloc(0),
				existingById: new Map(),
			},
			newEvents: [],
			skippedExisting: 0,
			total: 0,
		};
	}

	const ledger = readLedger(options.dataDir);
	const curriculum = readCurriculum(options.dataDir);
	const graph = readGraph(options.dataDir);
	const ctx: PlanContext = {
		dataDir: options.dataDir,
		ledger,
		curriculum,
		graph,
		chats: new Map(),
	};

	const newEvents: Array<Record<string, unknown>> = [];
	let skippedExisting = 0;
	const reasons: string[] = [];
	for (let index = 0; index < mappings.length; index++) {
		const mapping = mappings[index]!;
		try {
			const planned = planMapping(mapping, ctx);
			if (planned.existing) skippedExisting += 1;
			else newEvents.push(planned.event);
		} catch (err) {
			const inner =
				err instanceof BackfillRefused ? err.reasons : ["mapping could not be validated"];
			for (const reason of inner) {
				reasons.push(
					`mapping[${index}] (${mapping.chatId}/${mapping.toolCallId}): ${reason}`,
				);
			}
		}
	}
	if (reasons.length > 0) throw new BackfillRefused(reasons);
	return { ledger, newEvents, skippedExisting, total: mappings.length };
}

function assertBytesUnchanged(file: string, expected: Buffer, reason: string): void {
	let current: Buffer;
	try {
		current = fs.readFileSync(file);
	} catch {
		throw new BackfillRefused([reason]);
	}
	if (!current.equals(expected)) throw new BackfillRefused([reason]);
}

function writeUniqueBackup(eventsPath: string, bytes: Buffer): string {
	const dir = path.dirname(eventsPath);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	for (let attempt = 0; attempt < 32; attempt++) {
		const suffix = crypto.randomBytes(6).toString("hex");
		const backupPath = path.join(
			dir,
			`events.jsonl.backfill-teach-checks-${stamp}-${process.pid}-${suffix}.bak`,
		);
		let fd: number;
		try {
			fd = fs.openSync(
				backupPath,
				fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
				0o600,
			);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw new BackfillRefused(["could not create a unique events backup"]);
		}
		try {
			fs.writeFileSync(fd, bytes);
		} catch {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore close failures; the backup write already failed
			}
			try {
				fs.unlinkSync(backupPath);
			} catch {
				// ignore cleanup failure
			}
			throw new BackfillRefused(["could not write the events backup"]);
		}
		fs.closeSync(fd);
		return backupPath;
	}
	throw new BackfillRefused(["could not allocate a unique events backup name"]);
}

export interface ApplyDeps {
	/** Test seam fired after the backup is verified and before the final
	 *  unchanged-original check + append. Never lets a changed ledger pass. */
	beforeAppend?: () => void;
}

export interface ApplyResult {
	appended: number;
	backupPath?: string;
}

export function applyBackfill(
	dataDir: string,
	plan: PlanResult,
	deps: ApplyDeps = {},
): ApplyResult {
	if (plan.newEvents.length === 0) return { appended: 0 };
	const eventsPath = plan.ledger.eventsPath ?? path.join(dataDir, "epistemic", "events.jsonl");
	const original = plan.ledger.originalBytes;
	assertBytesUnchanged(
		eventsPath,
		original,
		"original events.jsonl changed before backup",
	);
	const backupPath = writeUniqueBackup(eventsPath, original);
	let appendAttempted = false;
	try {
		let backupBytes: Buffer;
		try {
			backupBytes = fs.readFileSync(backupPath);
		} catch {
			throw new BackfillRefused(["events backup could not be verified"]);
		}
		if (!backupBytes.equals(original)) {
			throw new BackfillRefused(["events backup does not match the original ledger"]);
		}
		deps.beforeAppend?.();
		assertBytesUnchanged(
			eventsPath,
			original,
			"original events.jsonl changed before append",
		);
		const needsSeparator =
			original.length > 0 && original[original.length - 1] !== 0x0a;
		const payload =
			(needsSeparator ? "\n" : "") +
			plan.newEvents.map((event) => JSON.stringify(event)).join("\n") +
			"\n";
		appendAttempted = true;
		fs.appendFileSync(eventsPath, payload, "utf8");
		const expected = Buffer.concat([original, Buffer.from(payload, "utf8")]);
		let after: Buffer;
		try {
			after = fs.readFileSync(eventsPath);
		} catch {
			throw new BackfillRefused(["events.jsonl could not be verified after append"]);
		}
		if (!after.equals(expected)) {
			throw new BackfillRefused(["events.jsonl changed unexpectedly during append"]);
		}
	} catch (err) {
		if (!appendAttempted) {
			try {
				fs.unlinkSync(backupPath);
			} catch {
				// The refusal stands even if the unapplied backup cannot be removed.
			}
		}
		throw err;
	}
	return { appended: plan.newEvents.length, backupPath };
}

export function main(
	argv: readonly string[],
	io: CliIo = {
		out: (line) => console.log(line),
		err: (line) => console.error(line),
	},
): number {
	let options: CliOptions;
	let plan: PlanResult;
	try {
		options = parseArgs(argv);
		plan = planBackfill(options);
	} catch (err) {
		const reasons =
			err instanceof BackfillRefused ? err.reasons : ["backfill refused"];
		for (const reason of reasons) io.err(`refused: ${reason}`);
		return 1;
	}

	if (!options.apply) {
		io.out(`mappings: ${plan.total}`);
		io.out(`would append: ${plan.newEvents.length}`);
		io.out(`skipped existing: ${plan.skippedExisting}`);
		io.out("dry run: no changes written");
		return 0;
	}

	try {
		const result = applyBackfill(options.dataDir, plan);
		io.out(`mappings: ${plan.total}`);
		io.out(`appended: ${result.appended}`);
		io.out(`skipped existing: ${plan.skippedExisting}`);
		if (result.backupPath) io.out(`backup: ${result.backupPath}`);
		else io.out("no changes written");
		return 0;
	} catch (err) {
		const reasons =
			err instanceof BackfillRefused ? err.reasons : ["apply refused"];
		for (const reason of reasons) io.err(`refused: ${reason}`);
		return 1;
	}
}

const entry = process.argv[1] ?? "";
if (
	entry.endsWith("backfill-teach-checks.ts") ||
	entry.endsWith("backfill-teach-checks.js")
) {
	process.exitCode = main(process.argv.slice(2));
}
