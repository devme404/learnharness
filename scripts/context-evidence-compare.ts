/**
 * Phase 3 local recent-evidence comparison CLI — explicit read-only chats dir.
 *
 * Usage:
 *   tsx scripts/context-evidence-compare.ts --source <chats-dir>
 *       [--max-files <n>] [--max-bytes <n>]
 *
 * The baseline is the frozen default API from commit 537c2f4b:
 * buildRecentEvidence(input) + formatRecentEvidenceNote(evidence), without
 * the optional optimized flag. The optimized run uses the shared-snapshot
 * signature buildRecentEvidence({...input, optimized: true, targetNodeIds,
 * visibleMessages: []}) and the same formatter.
 *
 * Coverage limits are explicit:
 *   - Both runs use one in-memory projected request prefix; no file is written
 *     and no network or model call is made.
 *   - The CLI cannot know which raw messages a real provider/CLI request
 *     actually renders, so it passes `visibleMessages: []` to skip dedup
 *     instead of claiming unverified visibility savings.
 *   - Cross-session saved records are included only for the same course, only
 *     when completed at or before the request cutoff, when every message has a
 *     trusted timestamp no later than that cutoff, and inside the current
 *     explicit/allowed target range. Material/unknown-scope records, local plan
 *     slugs and suspicious timestamps are excluded and marked in `missing`.
 *   - Items are matched across on/off runs by real source occurrence position
 *     (message occurrence key), never by raw or truncated text. For the
 *     non-optimized API, which omits source fields, an unfiltered same-snapshot
 *     optimized catalog is used only to recover those positions; unresolved
 *     identities are counted conservatively as loss and broken down in report.
 *   - Render checks use the actual per-item markers (`- [E#]` for optimized)
 *     and key status flags, never source URIs that are not rendered.
 *   - Output is aggregate-only: no raw text, ids, paths, hashes or credentials.
 *     Samples without verifiable scope are explicitly not a complete coverage
 *     claim. CLI errors use fixed codes only.
 */

import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import type { ChatRecord } from "../src/core/contracts.ts";
import type { ContextSourceStats } from "../src/core/context-replay.ts";
import { projectReplaySnapshot } from "../src/core/context-replay.ts";
import { projectSessionEvidence } from "../src/core/session-evidence.ts";
import {
	buildRecentEvidence,
	formatRecentEvidenceNote,
	RECENT_EVIDENCE_EXCERPT_LIMIT,
	RECENT_EVIDENCE_MAX_NOTE_CHARS,
	type RecentEvidence,
	type RecentEvidenceInput,
	type RecentEvidenceItem,
	type RecentEvidenceSource,
} from "../src/core/recent-evidence.ts";
import {
	ContextReplayCliError,
	readChatSource,
} from "./context-replay.ts";

const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const TRUSTED_COURSE_SOURCES = new Set(["course", "chapter", "nodes"]);
const OMITTED_MARKER = "- (older evidence omitted for brevity)";

export const HELP_TEXT = `Usage:
  tsx scripts/context-evidence-compare.ts --source <chats-dir> [--max-files <n>] [--max-bytes <n>]
`;

export type ContextEvidenceCompareCliErrorCode =
	| "unknown-argument"
	| "duplicate-argument"
	| "missing-value"
	| "invalid-integer"
	| "source-required";

export class ContextEvidenceCompareCliError extends Error {
	readonly code: ContextEvidenceCompareCliErrorCode;
	constructor(code: ContextEvidenceCompareCliErrorCode) {
		super(code);
		this.name = "ContextEvidenceCompareCliError";
		this.code = code;
	}
}

export type ParsedCompareArgs =
	| { mode: "help" }
	| { mode: "compare"; source: string; maxFiles: number; maxBytes: number };

function positiveInt(raw: string): number {
	if (!/^[1-9][0-9]*$/.test(raw)) {
		throw new ContextEvidenceCompareCliError("invalid-integer");
	}
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1) {
		throw new ContextEvidenceCompareCliError("invalid-integer");
	}
	return parsed;
}

export function parseArgs(argv: readonly string[]): ParsedCompareArgs {
	const args = [...argv];
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
		return { mode: "help" };
	}
	const known = new Set(["--source", "--max-files", "--max-bytes"]);
	const values = new Map<string, string>();
	while (args.length > 0) {
		const token = args.shift()!;
		if (token === "--help" || token === "-h") return { mode: "help" };
		let flag = token;
		let value: string | undefined;
		const equals = token.indexOf("=");
		if (equals > 0) {
			flag = token.slice(0, equals);
			value = token.slice(equals + 1);
		}
		if (!known.has(flag)) throw new ContextEvidenceCompareCliError("unknown-argument");
		if (values.has(flag)) throw new ContextEvidenceCompareCliError("duplicate-argument");
		if (value === undefined) {
			value = args.shift();
			if (value === undefined) throw new ContextEvidenceCompareCliError("missing-value");
		}
		if (value.length === 0) throw new ContextEvidenceCompareCliError("missing-value");
		values.set(flag, value);
	}
	const source = values.get("--source");
	if (!source) throw new ContextEvidenceCompareCliError("source-required");
	const maxFiles = values.has("--max-files")
		? positiveInt(values.get("--max-files")!)
		: DEFAULT_MAX_FILES;
	const maxBytes = values.has("--max-bytes")
		? positiveInt(values.get("--max-bytes")!)
		: DEFAULT_MAX_BYTES;
	return { mode: "compare", source, maxFiles, maxBytes };
}

type OptimizedInput = RecentEvidenceInput & {
	optimized: true;
	targetNodeIds: string[];
	visibleMessages: ChatRecord["messages"];
};
type BuildBaseline = (input: RecentEvidenceInput) => RecentEvidence;
type BuildOptimized = (input: OptimizedInput) => RecentEvidence;
type FormatEvidence = (evidence: RecentEvidence) => string | undefined;

export interface EvidenceCompareOptions {
	buildBaseline?: BuildBaseline;
	buildOptimized?: BuildOptimized;
	formatBaseline?: FormatEvidence;
	formatOptimized?: FormatEvidence;
	now?: () => number;
}

export interface EvidenceCompareReport {
	kind: "phase3-context-evidence-compare";
	baseline: "frozen-default-api";
	comparison: "same-in-memory-snapshot-dual-run";
	coverage: {
		source?: ContextSourceStats;
		sessions: {
			read: number;
			evaluated: number;
			skipped: { material: number; unsupportedKind: number; empty: number };
		};
		requests: {
			applicable: number;
			skippedEmptyPrefix: number;
			skippedIncompleteAssistant: number;
			skippedSyntheticAssistant: number;
			withBaselineNote: number;
			withOptimizedNote: number;
		};
		crossSessionExcluded: {
			noCompletedAt: number;
			scopeUnknown: number;
			scopeOutside: number;
			missingTimestamp: number;
			futureTimestamp: number;
			suspiciousTimestamp: number;
		};
		completeness: "not-established";
	};
	chars: { baseline: number; optimized: number; delta: number };
	latencyMs: { baseline: number; optimized: number };
	hits: {
		highConfidenceMissRequests: { baseline: number; optimized: number };
		independentSolutionRequests: { baseline: number; optimized: number };
	};
	keyItems: {
		baseline: number;
		optimized: number;
		lost: number;
		lostHighConfidenceMiss: number;
		lostIndependent: number;
	};
	render: {
		baselineItemsSelected: number;
		optimizedItemsSelected: number;
		baselineItemsRendered: number;
		optimizedItemsRendered: number;
		baselineKeyItemsRendered: number;
		optimizedKeyItemsRendered: number;
		baselineRenderLostKeyItems: number;
		optimizedRenderLostKeyItems: number;
		baselineHeadChars: number;
		optimizedHeadChars: number;
		baselineItemChars: number;
		optimizedItemChars: number;
	};
	noteBudget: {
		baselineLimitHits: number;
		optimizedLimitHits: number;
		baselineOmittedMarkers: number;
		optimizedOmittedMarkers: number;
	};
	ordering: {
		headChangedRequests: number;
		tailChangedRequests: number;
		reorderedRequests: number;
	};
	dedup: {
		visibility: "unknown-skipped";
		baselineItemsWithDedupedFields: number;
		optimizedItemsWithDedupedFields: number;
		optimizedDedupedFields: number;
	};
	compression: { samples: number; withEvidence: number };
	pairedErrors: { baseline: number; retained: number; missing: number };
	pairDiagnostics: {
		optimizedLinkedPairs: number;
		missingExplicitTarget: number;
		localSlugTargetsExcluded: number;
		timeUnknown: number;
		crossCourseIgnored: number;
		notLater: number;
	};
	identityResolution: {
		baselineResolvedBySource: number;
		baselineResolvedByCatalog: number;
		baselineUnresolved: number;
		baselineKeyUnresolved: number;
		optimizedResolvedBySource: number;
		optimizedResolvedByCatalog: number;
		optimizedUnresolved: number;
		optimizedKeyUnresolved: number;
	};
	missing: string[];
	checks: {
		readOnly: true;
		writesPerformed: 0;
		networkRequests: 0;
		rawContentInReport: false;
		identifiersInReport: false;
		hashesInReport: false;
		fixedErrorCodesOnly: true;
		crossSessionEndedOnly: true;
		futureLeakProtection: "prefix-and-timestamp";
		visibilityKnown: false;
		dedupSkippedForUnknownVisibility: true;
		identityByOccurrence: true;
	};
}

function timestampMs(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function hasMaterialScope(record: ChatRecord): boolean {
	const context = record.learningContext;
	return context?.source === "material" || context?.material !== undefined;
}

function isCourseScopeTrusted(record: ChatRecord): boolean {
	const context = record.learningContext;
	if (!context?.courseId) return true;
	if (typeof context.source !== "string" || !TRUSTED_COURSE_SOURCES.has(context.source)) {
		return false;
	}
	if (context.source === "nodes") {
		return Array.isArray(context.targetNodeIds) && context.targetNodeIds.some(
			(id) => typeof id === "string" && id.trim().length > 0,
		);
	}
	if (context.source === "chapter") {
		return typeof context.chapterId === "string" && context.chapterId.length > 0 ||
			Array.isArray(context.targetNodeIds) && context.targetNodeIds.some(
				(id) => typeof id === "string" && id.trim().length > 0,
			);
	}
	return true;
}

function isSupportedKind(record: ChatRecord): boolean {
	const kind = record.kind ?? "teach";
	return kind === "teach" || kind === "practice";
}

function assistantClass(message: unknown): "actual" | "incomplete" | "synthetic" | "not-assistant" {
	if (!message || typeof message !== "object") return "not-assistant";
	const value = message as {
		role?: unknown;
		provider?: unknown;
		model?: unknown;
		stopReason?: unknown;
	};
	if (value.role !== "assistant") return "not-assistant";
	if (value.provider === "synthetic" || value.model === "synthetic-conclude" || value.model === "synthetic") {
		return "synthetic";
	}
	if (value.stopReason === "error" || value.stopReason === "aborted" || value.stopReason === "pending") {
		return "incomplete";
	}
	return "actual";
}

function isCompactionMessage(message: unknown): boolean {
	if (!message || typeof message !== "object") return false;
	const value = message as { role?: unknown; customType?: unknown };
	return value.role === "custom" && value.customType === "compaction";
}

// ─── occurrence identity adapter ────────────────────────────────────────────

const normalizeSpaces = (value: string): string => value.replace(/\s+/g, " ").trim();

function excerptText(value: string | undefined): string | undefined {
	if (!value) return undefined;
	return value.length > RECENT_EVIDENCE_EXCERPT_LIMIT
		? `${value.slice(0, RECENT_EVIDENCE_EXCERPT_LIMIT - 1).trimEnd()}…`
		: value;
}

function keyFromSource(source: RecentEvidenceSource): string {
	return `ev:${source.sessionId}:${source.messageId}:${source.partIndex}:${source.kind}`;
}

function itemHasOccurrenceId(item: RecentEvidenceItem): boolean {
	return Boolean(item.evidenceId || item.source);
}

function sameOptional<T>(a: T | undefined, b: T | undefined): boolean {
	return (a ?? undefined) === (b ?? undefined);
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	const left = a ?? [];
	const right = b ?? [];
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function matchesBaselineItem(
	base: RecentEvidenceItem,
	opt: RecentEvidenceItem,
	boundNodeIds: readonly string[],
): boolean {
	if (base.sessionId !== opt.sessionId || base.sessionKind !== opt.sessionKind || base.atMs !== opt.atMs) return false;
	if (!sameOptional(base.question, excerptText(opt.question))) return false;
	if (!sameOptional(base.answer, excerptText(opt.answer))) return false;
	if (!sameOptional(base.reasoning, excerptText(opt.reasoning))) return false;
	if (!sameOptional(base.outcome, opt.outcome)) return false;
	if (!sameOptional(base.hintRung, opt.hintRung)) return false;
	if (!sameOptional(base.hintUsed, opt.hintUsed)) return false;
	if (!sameOptional(base.missClass, opt.missClass)) return false;
	if (!sameOptional(base.correct, opt.correct)) return false;
	if (!sameOptional(base.dontKnow, opt.dontKnow)) return false;
	if (!sameOptional(base.confidence, opt.confidence)) return false;
	if (!sameOptional(base.highConfidenceMiss, opt.highConfidenceMiss)) return false;
	if (!sameOptional(base.independent, opt.independent)) return false;
	if (!sameOptional(base.mode, opt.mode)) return false;
	if (!sameOptional(base.questionType, opt.questionType)) return false;
	const baseHints = base.hints ?? [];
	const optHints = (opt.hints ?? []).map(excerptText);
	if (!sameStringArray(baseHints, optHints as string[])) return false;
	// Baseline question items prefer the single course-bound node, while the
	// optimized run prefers the event's own node. Both are valid identities for
	// this same occurrence; never accept arbitrary different node sets.
	const sameNodes = sameStringArray(base.nodeIds, opt.nodeIds) ||
		(boundNodeIds.length > 0 && sameStringArray(base.nodeIds, boundNodeIds));
	if (!sameNodes) return false;
	if (!sameStringArray(base.targets, opt.targets)) return false;
	return true;
}

function matchesOptimizedItem(item: RecentEvidenceItem, opt: RecentEvidenceItem): boolean {
	if (item.sessionId !== opt.sessionId || item.sessionKind !== opt.sessionKind || item.atMs !== opt.atMs) return false;
	if (!sameOptional(item.question, opt.question)) return false;
	if (!sameOptional(item.answer, opt.answer)) return false;
	if (!sameOptional(item.reasoning, opt.reasoning)) return false;
	if (!sameOptional(item.outcome, opt.outcome)) return false;
	if (!sameOptional(item.hintRung, opt.hintRung)) return false;
	if (!sameOptional(item.hintUsed, opt.hintUsed)) return false;
	if (!sameOptional(item.missClass, opt.missClass)) return false;
	if (!sameOptional(item.correct, opt.correct)) return false;
	if (!sameOptional(item.dontKnow, opt.dontKnow)) return false;
	if (!sameOptional(item.confidence, opt.confidence)) return false;
	if (!sameOptional(item.highConfidenceMiss, opt.highConfidenceMiss)) return false;
	if (!sameOptional(item.independent, opt.independent)) return false;
	if (!sameOptional(item.mode, opt.mode)) return false;
	if (!sameOptional(item.questionType, opt.questionType)) return false;
	if (!sameStringArray(item.hints, opt.hints)) return false;
	if (!sameStringArray(item.nodeIds, opt.nodeIds)) return false;
	if (!sameStringArray(item.targets, opt.targets)) return false;
	return true;
}

function fallbackOccurrenceKey(item: RecentEvidenceItem): string {
	return [
		"fallback",
		item.sessionId,
		item.atMs ?? "",
		item.sessionKind,
		item.outcome ?? "",
		item.correct === undefined ? "" : String(item.correct),
		item.confidence ?? "",
		item.highConfidenceMiss ? "miss" : "",
		item.independent ? "independent" : "",
		item.nodeIds.join(","),
		(item.targets ?? []).join(","),
	].join("\u001f");
}

interface CatalogEntry {
	key: string;
	item: RecentEvidenceItem;
	atMs: number | null;
	usedForBaseline: boolean;
}

function baselineBoundNodeIds(record: ChatRecord): string[] {
	const raw = record.learningContext?.targetNodeIds;
	if (!Array.isArray(raw) || raw.length !== 1) return [];
	const only = raw[0];
	if (typeof only !== "string") return [];
	const clean = only.trim();
	return clean ? [clean] : [];
}

function buildOccurrenceCatalog(sharedInput: RecentEvidenceInput): CatalogEntry[] {
	// No allowed-node filter here: this catalog only recovers source positions
	// for the baseline run, whose permission rule and node preference differ
	// from optimized mode. Each comparison still runs both APIs with the same
	// explicit allowed scope.
	const catalog = buildRecentEvidence({
		...sharedInput,
		allowedNodeIds: undefined,
		optimized: true,
		maxItems: Number.MAX_SAFE_INTEGER,
		visibleMessages: [],
	});
	const entries: CatalogEntry[] = [];
	for (const item of catalog.items) {
		const key = item.evidenceId ?? (item.source ? keyFromSource(item.source) : undefined);
		if (!key) continue;
		entries.push({
			key,
			item,
			atMs: item.source?.atMs ?? null,
			usedForBaseline: false,
		});
	}
	return entries;
}

function resolveOccurrenceKey(
	item: RecentEvidenceItem,
	path: "baseline" | "optimized",
	catalog: readonly CatalogEntry[],
	boundBySession: ReadonlyMap<string, readonly string[]>,
): { key: string; unresolved: boolean; origin: "source" | "catalog" | "unresolved" } {
	if (item.evidenceId) return { key: item.evidenceId, unresolved: false, origin: "source" };
	if (item.source) return { key: keyFromSource(item.source), unresolved: false, origin: "source" };
	const mutable = catalog as CatalogEntry[];
	const boundNodeIds = boundBySession.get(item.sessionId) ?? [];
	for (const entry of mutable) {
		if (path === "baseline" && entry.usedForBaseline) continue;
		const matches = path === "baseline"
			? matchesBaselineItem(item, entry.item, boundNodeIds)
			: matchesOptimizedItem(item, entry.item);
		if (!matches) continue;
		if (path === "baseline") entry.usedForBaseline = true;
		return { key: entry.key, unresolved: false, origin: "catalog" };
	}
	// Unresolved identities are path-namespaced so they can never pair with an
	// item from the other run; callers count them conservatively as lost.
	return {
		key: `unresolved:${path}:${fallbackOccurrenceKey(item)}`,
		unresolved: true,
		origin: "unresolved",
	};
}

// ─── graph-target / course scope diagnostics ────────────────────────────────

interface SessionGraphMeta {
	courseId?: string;
	canonicalTargets: Set<string>;
	localSlugs: Set<string>;
	explicitTargetsByKey: Map<string, string[]>;
}

function cleanUniqueIds(values: readonly unknown[] | undefined): string[] {
	const out: string[] = [];
	for (const raw of values ?? []) {
		if (typeof raw !== "string") continue;
		const clean = raw.trim();
		if (clean && !out.includes(clean)) out.push(clean);
	}
	return out;
}

function explicitEventTargets(record: ChatRecord): Map<string, string[]> {
	const out = new Map<string, string[]>();
	const projected = projectSessionEvidence(record);
	if (!projected) return out;
	const posKey = (position: { messageId: string; partIndex: number }) =>
		`${position.messageId}:${position.partIndex}`;
	const questionNodes = new Map<string, string>();
	const problemTargets = new Map<string, string[]>();
	for (const event of projected.events) {
		if (event.kind === "question" && typeof event.nodeId === "string" && event.nodeId.trim()) {
			questionNodes.set(posKey(event), event.nodeId.trim());
		} else if (event.kind === "problem") {
			problemTargets.set(posKey(event), cleanUniqueIds(event.targets));
		}
	}
	for (const event of projected.events) {
		if (event.kind === "answer") {
			const node = event.pose ? questionNodes.get(posKey(event.pose)) : undefined;
			out.set(
				`ev:${record.id}:${event.messageId}:${event.partIndex}:answer`,
				node ? [node] : [],
			);
		} else if (event.kind === "outcome") {
			const targets = event.pose ? problemTargets.get(posKey(event.pose)) ?? [] : [];
			out.set(
				`ev:${record.id}:${event.messageId}:${event.partIndex}:outcome`,
				targets,
			);
		}
	}
	return out;
}

function graphMeta(record: ChatRecord, treeOverride?: ChatRecord["tree"]): SessionGraphMeta {
	const context = record.learningContext;
	const canonicalTargets = new Set<string>();
	for (const raw of context?.targetNodeIds ?? []) {
		if (typeof raw !== "string") continue;
		const clean = raw.trim();
		if (clean) canonicalTargets.add(clean);
	}
	const localSlugs = new Set<string>();
	const tree = treeOverride ?? record.tree;
	for (const node of tree?.nodes ?? []) {
		if (typeof node?.id === "string" && node.id.trim()) localSlugs.add(node.id.trim());
	}
	return {
		...(context?.courseId ? { courseId: context.courseId } : {}),
		canonicalTargets,
		localSlugs,
		explicitTargetsByKey: explicitEventTargets(record),
	};
}

function explicitGraphTargets(
	item: RecentEvidenceItem,
	key: string,
	meta: SessionGraphMeta | undefined,
): { targets: Set<string>; localSlugExcluded: boolean } {
	const targets = new Set<string>();
	let localSlugExcluded = false;
	// Prefer targets stated by the actual source event. A single course-bound
	// plan slug on the record is not an explicit graph target for the event.
	const rawTargets = meta?.explicitTargetsByKey.has(key)
		? meta.explicitTargetsByKey.get(key)!
		: [...item.nodeIds, ...(item.targets ?? [])];
	for (const raw of rawTargets) {
		if (typeof raw !== "string") continue;
		const id = raw.trim();
		if (!id) continue;
		if (meta && meta.localSlugs.has(id) && !meta.canonicalTargets.has(id)) {
			localSlugExcluded = true;
			continue;
		}
		targets.add(id);
	}
	return { targets, localSlugExcluded };
}

function sameCourse(
	metaA: SessionGraphMeta | undefined,
	metaB: SessionGraphMeta | undefined,
	sessionA: string,
	sessionB: string,
): boolean {
	if (metaA?.courseId && metaB?.courseId) return metaA.courseId === metaB.courseId;
	if (metaA?.courseId || metaB?.courseId) return false;
	return sessionA === sessionB;
}

function sameTarget(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	for (const id of a) if (b.has(id)) return true;
	return false;
}

function currentAllowedNodeIds(record: ChatRecord): ReadonlySet<string> | null {
	const context = record.learningContext;
	if (!context) return null;
	const ids = (context.targetNodeIds ?? [])
		.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
		.map((id) => id.trim());
	if (ids.length === 0) return null;
	if (context.source === "nodes" || context.source === "chapter" || context.source === "course") {
		return new Set(ids);
	}
	return null;
}

interface SavedDescriptor {
	record: ChatRecord;
	completedMs: number | null;
	createdAtMs: number | null;
	allMessagesDated: boolean;
	maxMessageTs: number | null;
	scopeTrusted: boolean;
}

function describeSaved(record: ChatRecord): SavedDescriptor {
	const timestamps = (Array.isArray(record.messages) ? record.messages : []).map(
		(message) => timestampMs((message as { timestamp?: unknown } | undefined)?.timestamp),
	);
	const dated = timestamps.filter((value): value is number => value !== null);
	return {
		record,
		completedMs: timestampMs(record.completedAt),
		createdAtMs: timestampMs(record.createdAt),
		allMessagesDated: timestamps.every((value) => value !== null),
		maxMessageTs: dated.length ? Math.max(...dated) : null,
		scopeTrusted: isCourseScopeTrusted(record),
	};
}

function noteRenderStats(note: string | undefined) {
	if (!note) {
		return {
			length: 0,
			itemLines: 0,
			itemChars: 0,
			headChars: 0,
			hasOmittedMarker: false,
			hitLimit: false,
		};
	}
	const lines = note.split("\n");
	let itemLines = 0;
	let itemChars = 0;
	for (const line of lines) {
		if (line.startsWith("- [")) {
			itemLines++;
			itemChars += line.length;
		}
	}
	return {
		length: note.length,
		itemLines,
		itemChars,
		headChars: note.length - itemChars,
		hasOmittedMarker: note.includes(OMITTED_MARKER),
		hitLimit: note.length >= RECENT_EVIDENCE_MAX_NOTE_CHARS,
	};
}

function noteItemLines(note: string | undefined): string[] {
	if (!note) return [];
	return note.split("\n").filter((line) => line.startsWith("- ["));
}

function optimizedLinesByIndex(note: string | undefined): Map<number, string> {
	const out = new Map<number, string>();
	if (!note) return out;
	for (const line of note.split("\n")) {
		const match = /^- \[E([1-9][0-9]*)\]/.exec(line);
		if (!match) continue;
		const index = Number(match[1]) - 1;
		if (!out.has(index)) out.set(index, line);
	}
	return out;
}

function lineHasKeyStatus(line: string, item: RecentEvidenceItem): boolean {
	if (item.highConfidenceMiss && !line.includes("HIGH-CONFIDENCE MISS")) return false;
	if (item.independent && !line.includes("independent solution")) return false;
	return true;
}

/** Pure aggregate comparison over already-read records. No output field
 * contains raw text, ids, paths or hashes. */
export function buildEvidenceCompareReport(
	records: ReadonlyArray<ChatRecord>,
	sourceStats?: ContextSourceStats,
	options: EvidenceCompareOptions = {},
): EvidenceCompareReport {
	const buildBaseline = options.buildBaseline ?? buildRecentEvidence;
	const buildOptimized = options.buildOptimized ??
		(buildRecentEvidence as unknown as BuildOptimized);
	const formatBaseline = options.formatBaseline ?? formatRecentEvidenceNote;
	const formatOptimized = options.formatOptimized ?? formatRecentEvidenceNote;
	const now = options.now ?? (() => performance.now());

	const missing = new Set<string>();
	const sessionsSkipped = { material: 0, unsupportedKind: 0, empty: 0 };
	const crossSessionExcluded = {
		noCompletedAt: 0,
		scopeUnknown: 0,
		scopeOutside: 0,
		missingTimestamp: 0,
		futureTimestamp: 0,
		suspiciousTimestamp: 0,
	};
	const savedByCourse = new Map<string, SavedDescriptor[]>();
	let sessionsEvaluated = 0;

	for (const record of records) {
		if (!isSupportedKind(record)) {
			sessionsSkipped.unsupportedKind++;
			continue;
		}
		if (hasMaterialScope(record)) {
			sessionsSkipped.material++;
			continue;
		}
		if (!Array.isArray(record.messages) || record.messages.length === 0) {
			sessionsSkipped.empty++;
			continue;
		}
		sessionsEvaluated++;
		const courseId = record.learningContext?.courseId;
		if (!courseId) continue;
		const descriptor = describeSaved(record);
		const list = savedByCourse.get(courseId) ?? [];
		list.push(descriptor);
		savedByCourse.set(courseId, list);
	}

	if (sessionsSkipped.material > 0) missing.add("material-sessions-skipped");
	if (sessionsSkipped.unsupportedKind > 0) missing.add("unsupported-sessions-skipped");

	let applicable = 0;
	let skippedEmptyPrefix = 0;
	let skippedIncompleteAssistant = 0;
	let skippedSyntheticAssistant = 0;
	let withBaselineNote = 0;
	let withOptimizedNote = 0;
	let baselineChars = 0;
	let optimizedChars = 0;
	let baselineMs = 0;
	let optimizedMs = 0;
	let baselineMissHits = 0;
	let optimizedMissHits = 0;
	let baselineIndependentHits = 0;
	let optimizedIndependentHits = 0;
	let baselineKeyItems = 0;
	let optimizedKeyItems = 0;
	let lostKeyItems = 0;
	let lostMiss = 0;
	let lostIndependent = 0;
	let compressionSamples = 0;
	let compressionWithEvidence = 0;
	let baselinePairs = 0;
	let retainedPairs = 0;
	let missingPairs = 0;
	let optimizedLinkedPairs = 0;
	const pairDiagnostics = {
		missingExplicitTarget: 0,
		localSlugTargetsExcluded: 0,
		timeUnknown: 0,
		crossCourseIgnored: 0,
		notLater: 0,
	};
	const identityResolution = {
		baselineResolvedBySource: 0,
		baselineResolvedByCatalog: 0,
		baselineUnresolved: 0,
		baselineKeyUnresolved: 0,
		optimizedResolvedBySource: 0,
		optimizedResolvedByCatalog: 0,
		optimizedUnresolved: 0,
		optimizedKeyUnresolved: 0,
	};
	const renderTotals = {
		baselineItemsSelected: 0,
		optimizedItemsSelected: 0,
		baselineItemsRendered: 0,
		optimizedItemsRendered: 0,
		baselineKeyItemsRendered: 0,
		optimizedKeyItemsRendered: 0,
		baselineRenderLostKeyItems: 0,
		optimizedRenderLostKeyItems: 0,
		baselineHeadChars: 0,
		optimizedHeadChars: 0,
		baselineItemChars: 0,
		optimizedItemChars: 0,
	};
	const noteBudget = {
		baselineLimitHits: 0,
		optimizedLimitHits: 0,
		baselineOmittedMarkers: 0,
		optimizedOmittedMarkers: 0,
	};
	const ordering = {
		headChangedRequests: 0,
		tailChangedRequests: 0,
		reorderedRequests: 0,
	};
	const dedup = {
		baselineItemsWithDedupedFields: 0,
		optimizedItemsWithDedupedFields: 0,
		optimizedDedupedFields: 0,
	};

	for (const record of records) {
		if (!isSupportedKind(record) || hasMaterialScope(record)) continue;
		if (!Array.isArray(record.messages) || record.messages.length === 0) continue;
		const courseId = record.learningContext?.courseId;
		const currentScopeTrusted = courseId ? isCourseScopeTrusted(record) : false;
		if (courseId && !currentScopeTrusted) {
			missing.add("current-scope-untrusted");
			missing.add("cross-session-scope-unknown");
		}
		const allowedNodeIds = currentAllowedNodeIds(record);
		const targetNodeIds = Array.isArray(record.learningContext?.targetNodeIds)
			? record.learningContext.targetNodeIds.filter(
				(id): id is string => typeof id === "string" && id.trim().length > 0,
			)
			: [];

		for (let index = 0; index < record.messages.length; index++) {
			const message = record.messages[index];
			const messageClass = assistantClass(message);
			if (messageClass === "incomplete") {
				skippedIncompleteAssistant++;
				continue;
			}
			if (messageClass === "synthetic") {
				skippedSyntheticAssistant++;
				continue;
			}
			if (messageClass !== "actual") continue;
			if (index === 0) {
				skippedEmptyPrefix++;
				continue;
			}
			applicable++;
			const projection = projectReplaySnapshot(record, index - 1);
			const snapshot = projection.snapshotRecord;
			const cutoffMs = projection.cutoffMs;
			if (cutoffMs === null) missing.add("request-cutoff-missing");
			if (projection.missing.includes("message-timestamp")) {
				missing.add("request-message-timestamp-missing");
			}
			if (projection.futureMessagesDropped > 0) {
				missing.add("future-current-messages-dropped");
			}
			if (projection.futureSideMessagesDropped > 0) {
				missing.add("future-side-messages-dropped");
			}
			if (projection.sideMessagesMissingTimestamp > 0) {
				missing.add("side-message-timestamp-missing");
			}

			const eligibleSaved: ChatRecord[] = [];
			if (currentScopeTrusted && courseId && cutoffMs !== null) {
				for (const candidate of savedByCourse.get(courseId) ?? []) {
					if (candidate.record.id === record.id) continue;
					if (hasMaterialScope(candidate.record)) {
						missing.add("material-sessions-skipped");
						continue;
					}
					if (!candidate.scopeTrusted) {
						crossSessionExcluded.scopeUnknown++;
						missing.add("cross-session-scope-unknown");
						continue;
					}
					if (candidate.completedMs === null) {
						crossSessionExcluded.noCompletedAt++;
						missing.add("saved-completed-at-missing");
						continue;
					}
					if (candidate.completedMs > cutoffMs) continue;
					if (!candidate.allMessagesDated || candidate.maxMessageTs === null) {
						crossSessionExcluded.missingTimestamp++;
						missing.add("saved-timestamp-missing");
						continue;
					}
					if (candidate.maxMessageTs > cutoffMs) {
						crossSessionExcluded.futureTimestamp++;
						missing.add("saved-future-timestamp");
						continue;
					}
					if (
						candidate.createdAtMs === null ||
						candidate.createdAtMs > cutoffMs ||
						candidate.maxMessageTs > candidate.completedMs
					) {
						crossSessionExcluded.suspiciousTimestamp++;
						missing.add("saved-suspicious-timestamp");
						continue;
					}
					const savedContext = candidate.record.learningContext;
					if (record.learningContext?.source === "chapter" && record.learningContext.chapterId) {
						if (savedContext?.chapterId !== record.learningContext.chapterId) {
							crossSessionExcluded.scopeOutside++;
							missing.add("cross-session-scope-outside");
							continue;
						}
					}
					if (allowedNodeIds && Array.isArray(savedContext?.targetNodeIds) && savedContext.targetNodeIds.length > 0) {
						const savedIds = savedContext.targetNodeIds
							.filter((id): id is string => typeof id === "string")
							.map((id) => id.trim());
						if (!savedIds.some((id) => allowedNodeIds.has(id))) {
							crossSessionExcluded.scopeOutside++;
							missing.add("cross-session-scope-outside");
							continue;
						}
					}
					eligibleSaved.push(candidate.record);
				}
			}

			const sharedInput: RecentEvidenceInput = {
				current: snapshot,
				saved: eligibleSaved,
				...(courseId ? { courseId } : {}),
				...(allowedNodeIds ? { allowedNodeIds } : {}),
			};
			const baselineStart = now();
			const baselineEvidence = buildBaseline(sharedInput);
			const baselineNote = formatBaseline(baselineEvidence);
			baselineMs += now() - baselineStart;

			const optimizedStart = now();
			const optimizedEvidence = buildOptimized({
				...sharedInput,
				optimized: true,
				targetNodeIds,
				visibleMessages: [],
			});
			const optimizedNote = formatOptimized(optimizedEvidence);
			optimizedMs += now() - optimizedStart;

			const needsCatalog = [...baselineEvidence.items, ...optimizedEvidence.items]
				.some((item) => !itemHasOccurrenceId(item));
			const catalog = needsCatalog ? buildOccurrenceCatalog(sharedInput) : [];
			const catalogTime = new Map<string, number | null>();
			for (const entry of catalog) catalogTime.set(entry.key, entry.atMs);
			const boundBySession = new Map<string, string[]>();
			boundBySession.set(sharedInput.current.id, baselineBoundNodeIds(sharedInput.current));
			for (const saved of sharedInput.saved ?? []) {
				boundBySession.set(saved.id, baselineBoundNodeIds(saved));
			}

			const baselineKeys: string[] = [];
			const optimizedKeys: string[] = [];
			for (const item of baselineEvidence.items) {
				const resolved = resolveOccurrenceKey(item, "baseline", catalog, boundBySession);
				const keyItem = Boolean(item.highConfidenceMiss || item.independent);
				if (resolved.origin === "source") identityResolution.baselineResolvedBySource++;
				else if (resolved.origin === "catalog") identityResolution.baselineResolvedByCatalog++;
				else {
					missing.add("item-identity-unresolved");
					identityResolution.baselineUnresolved++;
					if (keyItem) identityResolution.baselineKeyUnresolved++;
				}
				baselineKeys.push(resolved.key);
			}
			for (const item of optimizedEvidence.items) {
				const resolved = resolveOccurrenceKey(item, "optimized", catalog, boundBySession);
				const keyItem = Boolean(item.highConfidenceMiss || item.independent);
				if (resolved.origin === "source") identityResolution.optimizedResolvedBySource++;
				else if (resolved.origin === "catalog") identityResolution.optimizedResolvedByCatalog++;
				else {
					missing.add("item-identity-unresolved");
					identityResolution.optimizedUnresolved++;
					if (keyItem) identityResolution.optimizedKeyUnresolved++;
				}
				optimizedKeys.push(resolved.key);
			}

			const sessionMeta = new Map<string, SessionGraphMeta>();
			sessionMeta.set(snapshot.id, graphMeta(snapshot, record.tree));
			for (const saved of eligibleSaved) {
				sessionMeta.set(saved.id, graphMeta(saved));
			}
			const occurrenceTime = (key: string, item: RecentEvidenceItem): number | null => {
				if (catalogTime.has(key)) return catalogTime.get(key) ?? null;
				return item.source && keyFromSource(item.source) === key ? item.source.atMs : null;
			};

			const baselineLength = baselineNote?.length ?? 0;
			const optimizedLength = optimizedNote?.length ?? 0;
			baselineChars += baselineLength;
			optimizedChars += optimizedLength;
			if (baselineLength > 0) withBaselineNote++;
			if (optimizedLength > 0) withOptimizedNote++;

			const baseHasMiss = baselineEvidence.items.some((item) => item.highConfidenceMiss);
			const optHasMiss = optimizedEvidence.items.some((item) => item.highConfidenceMiss);
			if (baseHasMiss) baselineMissHits++;
			if (optHasMiss) optimizedMissHits++;
			const baseHasIndependent = baselineEvidence.items.some((item) => item.independent);
			const optHasIndependent = optimizedEvidence.items.some((item) => item.independent);
			if (baseHasIndependent) baselineIndependentHits++;
			if (optHasIndependent) optimizedIndependentHits++;

			const optKeySet = new Set(optimizedKeys);
			const optByKey = new Map<string, RecentEvidenceItem>();
			optimizedEvidence.items.forEach((item, i) => {
				const key = optimizedKeys[i]!;
				if (!optByKey.has(key)) optByKey.set(key, item);
			});
			const baselineKeyEntries: Array<{ key: string; item: RecentEvidenceItem }> = [];
			for (const [i, item] of baselineEvidence.items.entries()) {
				if (!item.highConfidenceMiss && !item.independent) continue;
				baselineKeyItems++;
				const key = baselineKeys[i]!;
				baselineKeyEntries.push({ key, item });
				if (optKeySet.has(key)) continue;
				lostKeyItems++;
				if (item.highConfidenceMiss) lostMiss++;
				if (item.independent) lostIndependent++;
			}
			optimizedKeyItems += optimizedEvidence.items.filter(
				(item) => item.highConfidenceMiss || item.independent,
			).length;

			const baselineRender = noteRenderStats(baselineNote);
			const optimizedRender = noteRenderStats(optimizedNote);
			const baselineLines = noteItemLines(baselineNote);
			const optimizedLines = optimizedLinesByIndex(optimizedNote);
			renderTotals.baselineItemsSelected += baselineEvidence.items.length;
			renderTotals.optimizedItemsSelected += optimizedEvidence.items.length;
			renderTotals.baselineItemsRendered += baselineRender.itemLines;
			renderTotals.optimizedItemsRendered += optimizedRender.itemLines;
			renderTotals.baselineHeadChars += baselineRender.headChars;
			renderTotals.optimizedHeadChars += optimizedRender.headChars;
			renderTotals.baselineItemChars += baselineRender.itemChars;
			renderTotals.optimizedItemChars += optimizedRender.itemChars;
			if (baselineRender.hitLimit) noteBudget.baselineLimitHits++;
			if (optimizedRender.hitLimit) noteBudget.optimizedLimitHits++;
			if (baselineRender.hasOmittedMarker) noteBudget.baselineOmittedMarkers++;
			if (optimizedRender.hasOmittedMarker) noteBudget.optimizedOmittedMarkers++;

			for (let i = 0; i < baselineEvidence.items.length; i++) {
				const item = baselineEvidence.items[i]!;
				if (!item.highConfidenceMiss && !item.independent) continue;
				const line = baselineLines[i];
				const rendered = line !== undefined && lineHasKeyStatus(line, item);
				if (rendered) renderTotals.baselineKeyItemsRendered++;
				else renderTotals.baselineRenderLostKeyItems++;
			}
			for (const [i, item] of optimizedEvidence.items.entries()) {
				if (!item.highConfidenceMiss && !item.independent) continue;
				const line = optimizedLines.get(i);
				const rendered = line !== undefined && lineHasKeyStatus(line, item);
				if (rendered) renderTotals.optimizedKeyItemsRendered++;
				else renderTotals.optimizedRenderLostKeyItems++;
			}

			for (const item of baselineEvidence.items) {
				if ((item.dedupedFields ?? []).length > 0) dedup.baselineItemsWithDedupedFields++;
			}
			for (const item of optimizedEvidence.items) {
				const fields = item.dedupedFields ?? [];
				if (fields.length > 0) dedup.optimizedItemsWithDedupedFields++;
				dedup.optimizedDedupedFields += fields.length;
			}

			if (baselineKeys.length > 0 && optimizedKeys.length > 0) {
				if (baselineKeys[0] !== optimizedKeys[0]) ordering.headChangedRequests++;
				if (baselineKeys[baselineKeys.length - 1] !== optimizedKeys[optimizedKeys.length - 1]) {
					ordering.tailChangedRequests++;
				}
				const optIndex = new Map(optimizedKeys.map((key, i) => [key, i]));
				const baseSet = new Set(baselineKeys);
				const commonBase = baselineKeys.filter((key) => optIndex.has(key));
				const commonOpt = optimizedKeys.filter((key) => baseSet.has(key));
				if (commonBase.length > 1 && commonBase.some((key, i) => key !== commonOpt[i])) {
					ordering.reorderedRequests++;
				}
			}

			if (snapshot.messages.some(isCompactionMessage)) {
				compressionSamples++;
				if (baselineEvidence.items.length > 0) compressionWithEvidence++;
			}

			// Strict repair pairing: same explicit graph target, resolved course,
			// actual occurrence times, and a later independent no-hint success.
			const pairKeys = new Set<string>();
			for (let i = 0; i < baselineEvidence.items.length; i++) {
				const miss = baselineEvidence.items[i]!;
				if (!miss.highConfidenceMiss) continue;
				const missKey = baselineKeys[i]!;
				const missMeta = sessionMeta.get(miss.sessionId);
				const missTargetInfo = explicitGraphTargets(miss, missKey, missMeta);
				if (missTargetInfo.targets.size === 0) {
					if (missTargetInfo.localSlugExcluded) {
						pairDiagnostics.localSlugTargetsExcluded++;
						missing.add("pair-target-local-plan-slug");
					} else {
						pairDiagnostics.missingExplicitTarget++;
						missing.add("pair-target-missing");
					}
					continue;
				}
				const missTime = occurrenceTime(missKey, miss);
				if (missTime === null) {
					pairDiagnostics.timeUnknown++;
					missing.add("pair-time-unknown");
					continue;
				}
				let best: { index: number; time: number } | null = null;
				for (let j = 0; j < baselineEvidence.items.length; j++) {
					if (i === j) continue;
					const answer = baselineEvidence.items[j]!;
					if (answer.independent !== true || answer.correct !== true) continue;
					const answerKey = baselineKeys[j]!;
					const answerMeta = sessionMeta.get(answer.sessionId);
					if (!sameCourse(missMeta, answerMeta, miss.sessionId, answer.sessionId)) {
						pairDiagnostics.crossCourseIgnored++;
						missing.add("pair-cross-course-ignored");
						continue;
					}
					const answerTargetInfo = explicitGraphTargets(answer, answerKey, answerMeta);
					if (answerTargetInfo.targets.size === 0) {
						if (answerTargetInfo.localSlugExcluded) {
							pairDiagnostics.localSlugTargetsExcluded++;
							missing.add("pair-target-local-plan-slug");
						} else {
							pairDiagnostics.missingExplicitTarget++;
							missing.add("pair-target-missing");
						}
						continue;
					}
					if (!sameTarget(missTargetInfo.targets, answerTargetInfo.targets)) continue;
					const answerTime = occurrenceTime(answerKey, answer);
					if (answerTime === null) {
						pairDiagnostics.timeUnknown++;
						missing.add("pair-time-unknown");
						continue;
					}
					if (answerTime <= missTime) {
						pairDiagnostics.notLater++;
						continue;
					}
					if (
						best === null ||
						answerTime < best.time ||
						(answerTime === best.time && j < best.index)
					) {
						best = { index: j, time: answerTime };
					}
				}
				if (best === null) continue;
				pairKeys.add(`${missKey}\u001e${baselineKeys[best.index]!}`);
			}
			for (const pairKey of pairKeys) {
				const [missKey, answerKey] = pairKey.split("\u001e");
				baselinePairs++;
				const optMiss = missKey ? optByKey.get(missKey) : undefined;
				const optAnswer = answerKey ? optByKey.get(answerKey) : undefined;
				if (missKey && answerKey && optMiss && optAnswer) {
					retainedPairs++;
					if (
						optMiss.repair?.role === "miss" &&
						optAnswer.repair?.role === "repair" &&
						optMiss.repair.pairId === optAnswer.repair.pairId
					) {
						optimizedLinkedPairs++;
					}
				} else {
					missingPairs++;
				}
			}
		}
	}

	if (skippedIncompleteAssistant > 0) missing.add("incomplete-assistant-messages-skipped");
	if (skippedSyntheticAssistant > 0) missing.add("synthetic-assistant-messages-skipped");
	missing.add("visibility-unknown-dedup-skipped");

	if (sourceStats) {
		if (sourceStats.skipped.truncated > 0) missing.add("source-truncated");
		if (sourceStats.skipped.malformedRecord > 0) missing.add("source-invalid-records");
		if (sourceStats.skipped.unsupportedVersion > 0) missing.add("source-unsupported-versions");
		if (
			sourceStats.skipped.symlink > 0 ||
			sourceStats.skipped.notRegular > 0 ||
			sourceStats.skipped.invalidName > 0 ||
			sourceStats.skipped.tooLarge > 0 ||
			sourceStats.skipped.malformedJson > 0 ||
			sourceStats.skipped.readError > 0
		) {
			missing.add("source-entries-skipped");
		}
	}

	const roundMs = (value: number) => Math.round(value * 1000) / 1000;
	return {
		kind: "phase3-context-evidence-compare",
		baseline: "frozen-default-api",
		comparison: "same-in-memory-snapshot-dual-run",
		coverage: {
			...(sourceStats ? { source: sourceStats } : {}),
			sessions: {
				read: records.length,
				evaluated: sessionsEvaluated,
				skipped: sessionsSkipped,
			},
			requests: {
				applicable,
				skippedEmptyPrefix,
				skippedIncompleteAssistant,
				skippedSyntheticAssistant,
				withBaselineNote,
				withOptimizedNote,
			},
			crossSessionExcluded,
			completeness: "not-established",
		},
		chars: {
			baseline: baselineChars,
			optimized: optimizedChars,
			delta: optimizedChars - baselineChars,
		},
		latencyMs: {
			baseline: roundMs(baselineMs),
			optimized: roundMs(optimizedMs),
		},
		hits: {
			highConfidenceMissRequests: {
				baseline: baselineMissHits,
				optimized: optimizedMissHits,
			},
			independentSolutionRequests: {
				baseline: baselineIndependentHits,
				optimized: optimizedIndependentHits,
			},
		},
		keyItems: {
			baseline: baselineKeyItems,
			optimized: optimizedKeyItems,
			lost: lostKeyItems,
			lostHighConfidenceMiss: lostMiss,
			lostIndependent,
		},
		render: renderTotals,
		noteBudget,
		ordering,
		dedup: {
			visibility: "unknown-skipped",
			...dedup,
		},
		compression: { samples: compressionSamples, withEvidence: compressionWithEvidence },
		pairedErrors: { baseline: baselinePairs, retained: retainedPairs, missing: missingPairs },
		pairDiagnostics: {
			optimizedLinkedPairs,
			...pairDiagnostics,
		},
		identityResolution,
		missing: [...missing].sort(),
		checks: {
			readOnly: true,
			writesPerformed: 0,
			networkRequests: 0,
			rawContentInReport: false,
			identifiersInReport: false,
			hashesInReport: false,
			fixedErrorCodesOnly: true,
			crossSessionEndedOnly: true,
			futureLeakProtection: "prefix-and-timestamp",
			visibilityKnown: false,
			dedupSkippedForUnknownVisibility: true,
			identityByOccurrence: true,
		},
	};
}

export function main(argv: readonly string[]): number {
	try {
		const parsed = parseArgs(argv);
		if (parsed.mode === "help") {
			process.stdout.write(HELP_TEXT);
			return 0;
		}
		const source = readChatSource(parsed.source, {
			maxFiles: parsed.maxFiles,
			maxBytes: parsed.maxBytes,
		});
		const report = buildEvidenceCompareReport(source.records, source.stats);
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	} catch (error) {
		const code =
			error instanceof ContextEvidenceCompareCliError ||
			error instanceof ContextReplayCliError
				? error.code
				: "unexpected-error";
		process.stderr.write(`context-evidence-compare: ${code}\n`);
		return 1;
	}
}

const invokedAsCli =
	process.argv[1] != null &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsCli) process.exitCode = main(process.argv.slice(2));
