/**
 * Phase 4 precondition: read-only comparison harness for future
 * `projectScopeForPrompt` vs baseline `buildSessionScopePrompt`.
 *   tsx scripts/context-scope-compare.ts --source <chats> --graph <graph-dir> --courses <courses.json>
 *   tsx scripts/context-scope-compare.ts --synthetic
 * Current-snapshot recomputation from each session's final state only (never
 * historical graph); reads only explicit chats, fixed ledgers and courses.json
 * via non-symlink bounded readers; skips material bodies; emits aggregate-only
 * fixed enums/numbers (no text/paths/ids/errors/hashes, no network/model/token/
 * tool-round-trip claims). Uses the real `projectScopeForPrompt`; tests may
 * inject a projector.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import type { ChatRecord, CourseScope, CrossScopeEdge, GraphChain, GraphNode, NaturalChapter, TombstoneEntry } from "../src/core/contracts.ts";
import {
	activeProblemOf,
	danglingQuestionOf,
	hasProbeDone,
	type LhMessage,
} from "../src/core/native-messages.ts";
import { projectScopeForPrompt } from "../src/core/scope-projection.ts";
import { buildSessionScopePrompt, resolveSessionScope, type ResolvedSessionScope } from "../src/core/session-scope.ts";
import { parseJsonlValid } from "../src/store/epistemic.ts";
import { ContextReplayCliError, readChatSource, readRegularFileNoFollow } from "./context-replay.ts";

const MAX_BYTES = 32 * 1024 * 1024;
const SYNTHETIC_COUNTS = [10, 100, 500, 1000] as const;
export const HELP_TEXT = `Usage:
  tsx scripts/context-scope-compare.ts --source <chats> --graph <graph-dir> --courses <courses.json> [--max-files <n>] [--max-bytes <n>]
  tsx scripts/context-scope-compare.ts --synthetic
`;
export type ScopeCompareErrorCode =
	| "unknown-argument" | "duplicate-argument" | "missing-value" | "invalid-integer"
	| "conflicting-mode" | "missing-argument"
	| "graph-unavailable" | "graph-symlink" | "graph-not-directory"
	| "courses-symlink" | "courses-not-file" | "courses-invalid";
export class ContextScopeCompareError extends Error {
	readonly code: ScopeCompareErrorCode;
	constructor(code: ScopeCompareErrorCode) { super(code); this.name = "ContextScopeCompareError"; this.code = code; }
}
export type ScopePhase = "planning" | "execution";
export interface ScopeProjectionInput {
	scope: ResolvedSessionScope;
	record: ChatRecord;
	chains: readonly GraphChain[];
	crossEdges: readonly CrossScopeEdge[];
	canLookup: boolean;
	phase: ScopePhase;
	currentStep?: string;
}
export interface ScopeProjectionResult {
	text: string | undefined;
	manifest: { reason: string; visibleNodeCount: number };
	visibleNodeIds: readonly string[];
}
export type ScopeProjector = (input: ScopeProjectionInput) => ScopeProjectionResult;
export type ParsedScopeArgs = { mode: "help" } | { mode: "synthetic" } |
	{ mode: "real"; source: string; graph: string; courses: string; maxFiles: number; maxBytes: number };

function positiveInt(raw: string): number {
	if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
		throw new ContextScopeCompareError("invalid-integer");
	}
	return Number(raw);
}

export function parseArgs(argv: readonly string[]): ParsedScopeArgs {
	const args = [...argv];
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return { mode: "help" };
	const values = new Map<string, string>();
	const known = new Set(["--source", "--graph", "--courses", "--max-files", "--max-bytes"]);
	let synthetic = false;
	while (args.length > 0) {
		const token = args.shift()!;
		if (token === "--help" || token === "-h") return { mode: "help" };
		if (token === "--synthetic") {
			if (synthetic) throw new ContextScopeCompareError("duplicate-argument");
			synthetic = true;
			continue;
		}
		let flag = token, value: string | undefined;
		const eq = token.indexOf("=");
		if (eq > 0) { flag = token.slice(0, eq); value = token.slice(eq + 1); }
		if (!known.has(flag)) throw new ContextScopeCompareError("unknown-argument");
		if (values.has(flag)) throw new ContextScopeCompareError("duplicate-argument");
		if (value === undefined) {
			value = args.shift();
			if (value === undefined) throw new ContextScopeCompareError("missing-value");
		}
		if (value.length === 0) throw new ContextScopeCompareError("missing-value");
		values.set(flag, value);
	}
	if (synthetic) {
		if (values.size > 0) throw new ContextScopeCompareError("conflicting-mode");
		return { mode: "synthetic" };
	}
	const source = values.get("--source"), graph = values.get("--graph"), courses = values.get("--courses");
	if (!source || !graph || !courses) throw new ContextScopeCompareError("missing-argument");
	return {
		mode: "real", source, graph, courses,
		maxFiles: values.has("--max-files") ? positiveInt(values.get("--max-files")!) : 500,
		maxBytes: values.has("--max-bytes") ? positiveInt(values.get("--max-bytes")!) : MAX_BYTES,
	};
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
const isNode = (v: unknown): v is GraphNode => isRecord(v) && isString(v.id) && isString(v.name) &&
	isString(v.statement) && (v.courseIds === undefined || isStrArray(v.courseIds)) &&
	(v.nodeRole === undefined || isString(v.nodeRole));
const isChain = (v: unknown): v is GraphChain => isRecord(v) && isString(v.id) &&
	isStrArray(v.premises) && v.premises.length > 0 && isString(v.conclusion) && isString(v.createdAt);
const EDGE_KINDS = new Set(["refines", "isomorphic_to", "confusable_with", "homonym_conflict"]);
const isCrossEdge = (v: unknown): v is CrossScopeEdge => isRecord(v) && isString(v.id) &&
	isString(v.kind) && EDGE_KINDS.has(v.kind) && isString(v.fromNodeId) && isString(v.toNodeId) && isString(v.createdAt);
const isTombstone = (v: unknown): v is TombstoneEntry => isRecord(v) && isString(v.id) &&
	isString(v.kind) && isString(v.createdAt) && (v.kind === "merge_into"
		? isStrArray(v.fromIds) && isString(v.toId) && isString(v.reason)
		: v.kind === "split_into" ? isString(v.fromId) && isString(v.coreId) && isString(v.deltaId) && isString(v.reason)
			: v.kind === "regime_narrowed" && isString(v.nodeId) && isStrArray(v.addedRegimes));

function readFixed(filePath: string, allowMissing: boolean, kind: "graph" | "courses"): string | undefined {
	let info: fs.Stats;
	try { info = fs.lstatSync(filePath); } catch {
		if (allowMissing) return undefined;
		throw new ContextScopeCompareError(kind === "graph" ? "graph-unavailable" : "courses-invalid");
	}
	if (info.isSymbolicLink()) throw new ContextScopeCompareError(kind === "graph" ? "graph-symlink" : "courses-symlink");
	if (!info.isFile()) throw new ContextScopeCompareError(kind === "graph" ? "graph-unavailable" : "courses-not-file");
	return readRegularFileNoFollow(filePath, MAX_BYTES);
}
function readLedger<T>(filePath: string, isValid: (v: unknown) => v is T): { items: T[]; badLines: number } {
	const raw = readFixed(filePath, true, "graph");
	if (raw === undefined) return { items: [], badLines: 0 };
	const parsed = parseJsonlValid(raw, isValid);
	return { items: parsed.items, badLines: parsed.corruptLines + parsed.invalidLines };
}

export function readScopeSource(input: {
	source: string; graph: string; courses: string; maxFiles?: number; maxBytes?: number;
}) {
	const source = readChatSource(input.source, {
		...(input.maxFiles !== undefined ? { maxFiles: input.maxFiles } : {}),
		...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
	});
	let graphInfo: fs.Stats;
	try { graphInfo = fs.lstatSync(input.graph); } catch { throw new ContextScopeCompareError("graph-unavailable"); }
	if (graphInfo.isSymbolicLink()) throw new ContextScopeCompareError("graph-symlink");
	if (!graphInfo.isDirectory()) throw new ContextScopeCompareError("graph-not-directory");
	const nodes = readLedger(path.join(input.graph, "nodes.jsonl"), isNode);
	const chains = readLedger(path.join(input.graph, "chains.jsonl"), isChain);
	const crossEdges = readLedger(path.join(input.graph, "cross-edges.jsonl"), isCrossEdge);
	const tombstones = readLedger(path.join(input.graph, "tombstones.jsonl"), isTombstone);
	const rawCourses = readFixed(input.courses, false, "courses");
	let parsed: unknown;
	try { parsed = JSON.parse(rawCourses ?? ""); } catch { throw new ContextScopeCompareError("courses-invalid"); }
	if (!isRecord(parsed) || !Array.isArray(parsed.courses) || !Array.isArray(parsed.chapters)) {
		throw new ContextScopeCompareError("courses-invalid");
	}
	const badLines = nodes.badLines + chains.badLines + crossEdges.badLines + tombstones.badLines;
	const skip = source.stats.skipped;
	const missing: string[] = [];
	if (badLines > 0) missing.push("graph-ledger-invalid-lines");
	if (skip.truncated > 0) missing.push("source-truncated");
	if (skip.symlink + skip.notRegular + skip.readError + skip.malformedJson + skip.malformedRecord +
		skip.tooLarge + skip.invalidName + skip.unsupportedVersion > 0) missing.push("source-entries-skipped");
	return {
		records: source.records, sourceStats: source.stats,
		graph: { nodes: nodes.items, chains: chains.items, crossEdges: crossEdges.items, tombstones: tombstones.items, badLines },
		curriculum: { courses: parsed.courses as CourseScope[], chapters: parsed.chapters as NaturalChapter[] },
		missing,
	};
}

export type ConditionKey = "planning-lookup" | "execution-lookup" | "execution-no-lookup";
const CONDITIONS: ReadonlyArray<{ key: ConditionKey; phase: ScopePhase; canLookup: boolean }> = [
	{ key: "planning-lookup", phase: "planning", canLookup: true },
	{ key: "execution-lookup", phase: "execution", canLookup: true },
	{ key: "execution-no-lookup", phase: "execution", canLookup: false },
];
export type ReasonClass = "absent" | "restricted" | "lookup-unavailable" | "other";
export type MissingCode =
	| "material-sessions-skipped" | "unsupported-sessions-skipped" | "empty-sessions-skipped"
	| "fallback-reason-missing" | "unauthorized-visible-node" | "target-recall-missing"
	| "explicit-selection-missing"
	| "manifest-count-mismatch" | "graph-ledger-invalid-lines" | "source-truncated" | "source-entries-skipped";
type RoleHit = { required: number; hit: number; missing: number };
export type ForbiddenTemplate = "targetField" | "courseGoalOrTitle" | "otherFixed";
export type ForbiddenLeak = {
	visibleIds: number; textHits: number;
	baselineSameHits: number; newHits: number;
	exactIdHits: number; substringOnlyHits: number;
	locationClasses: Record<ForbiddenTemplate, number>;
};
export type ScopeAggregate = {
	runs: number; chars: { baseline: number; candidate: number; delta: number };
	latencyMs: { baseline: number; candidate: number }; visibleNodeCount: { candidate: number; max: number };
	targetRecall: { required: number; visible: number; missing: number };
	forbiddenLeak: ForbiddenLeak;
	textHits: { target: RoleHit; prerequisite: RoleHit; confusion: RoleHit };
	explicitSelection: { required: number; retained: number; missing: number };
	roundTrips: { baseline: number; candidate: number };
	tokens: { baseline: null; candidate: null };
	shortened: number;
	fallback: { required: number; withReason: number; missing: number };
	reasonClasses: Record<ReasonClass, number>; missing: MissingCode[];
};
const emptyRoleHit = (): RoleHit => ({ required: 0, hit: 0, missing: 0 });
const emptyAgg = (): ScopeAggregate => ({
	runs: 0, chars: { baseline: 0, candidate: 0, delta: 0 }, latencyMs: { baseline: 0, candidate: 0 },
	visibleNodeCount: { candidate: 0, max: 0 }, targetRecall: { required: 0, visible: 0, missing: 0 },
	forbiddenLeak: {
		visibleIds: 0, textHits: 0, baselineSameHits: 0, newHits: 0,
		exactIdHits: 0, substringOnlyHits: 0,
		locationClasses: { targetField: 0, courseGoalOrTitle: 0, otherFixed: 0 },
	},
	textHits: { target: emptyRoleHit(), prerequisite: emptyRoleHit(), confusion: emptyRoleHit() },
	explicitSelection: { required: 0, retained: 0, missing: 0 },
	roundTrips: { baseline: 0, candidate: 0 }, tokens: { baseline: null, candidate: null }, shortened: 0,
	fallback: { required: 0, withReason: 0, missing: 0 },
	reasonClasses: { absent: 0, restricted: 0, "lookup-unavailable": 0, other: 0 }, missing: [],
});
const addMissing = (agg: ScopeAggregate, code: MissingCode) => {
	if (!agg.missing.includes(code)) agg.missing.push(code);
};
function classifyReason(reason: string, text: string | undefined): ReasonClass {
	if (reason.trim().length === 0) return text === undefined ? "absent" : "other";
	if (/lookup|unavailable|offline/i.test(reason)) return "lookup-unavailable";
	if (/restrict|denied|forbidden|unavailable/i.test(reason)) return "restricted";
	return "other";
}
const WORD_CHAR = /[A-Za-z0-9_]/;
function idTokenIndex(text: string, id: string): number {
	if (id.length === 0) return -1;
	let from = 0;
	for (;;) {
		const index = text.indexOf(id, from);
		if (index < 0) return -1;
		const before = index > 0 ? text[index - 1]! : "";
		const after = text[index + id.length] ?? "";
		if (!(before && WORD_CHAR.test(before)) && !(after && WORD_CHAR.test(after))) return index;
		from = index + 1;
	}
}
function idMentioned(text: string, id: string): boolean {
	return idTokenIndex(text, id) >= 0;
}
function nodeMatch(text: string, node: GraphNode): { exactId: boolean; index: number } | null {
	const idIndex = idTokenIndex(text, node.id);
	if (idIndex >= 0) return { exactId: true, index: idIndex };
	for (const token of [node.name, node.statement]) {
		if (token.length === 0) continue;
		const index = text.indexOf(token);
		if (index >= 0) return { exactId: false, index };
	}
	return null;
}
function nodeMentioned(text: string, node: GraphNode): boolean {
	return nodeMatch(text, node) !== null;
}
const TARGET_LINE = /^(?:Verified current target:|Authorized direct prerequisites:|Confirmed confusions \/ homonym distinctions:|Course nodes:|Allowed target nodes:|Other authorized course nodes not listed|Optional direct prerequisite)/;
const TITLE_LINE = /^(?:Goal:|Course:|Chapter:|- (?:Course|Chapter|Original material snapshot):)/;
function classifyForbiddenTemplate(text: string, index: number): ForbiddenTemplate {
	const start = text.lastIndexOf("\n", index - 1) + 1;
	const end = text.indexOf("\n", index);
	const line = text.slice(start, end < 0 ? text.length : end);
	if (TARGET_LINE.test(line)) return "targetField";
	if (TITLE_LINE.test(line)) return "courseGoalOrTitle";
	return "otherFixed";
}
function activeProblemTargetIds(record: ChatRecord): string[] {
	const input = activeProblemOf(record.messages as readonly LhMessage[])?.input;
	const raw = isRecord(input) && Array.isArray(input.target) ? input.target : [];
	const ids: string[] = [];
	for (const item of raw) {
		if (isString(item) && item.trim() && !ids.includes(item.trim())) ids.push(item.trim());
	}
	return ids;
}
function roleIds(record: ChatRecord, chains: readonly GraphChain[], crossEdges: readonly CrossScopeEdge[]): {
	target: string[]; prerequisite: string[]; confusion: string[];
} {
	const target = activeProblemTargetIds(record);
	const prerequisite: string[] = [];
	const confusion: string[] = [];
	for (const chain of chains) {
		if (!target.includes(chain.conclusion)) continue;
		for (const premise of chain.premises) if (premise.length > 0 && premise !== chain.conclusion && !prerequisite.includes(premise)) prerequisite.push(premise);
	}
	for (const edge of crossEdges) {
		if (edge.kind !== "confusable_with" && edge.kind !== "homonym_conflict") continue;
		const endpoints = [edge.fromNodeId, edge.toNodeId];
		if (!endpoints.some((id) => target.includes(id))) continue;
		const other = endpoints.find((id) => !target.includes(id));
		if (other && other.length > 0 && !confusion.includes(other)) confusion.push(other);
	}
	return { target, prerequisite, confusion };
}
function explicitSelectionIds(record: ChatRecord, scope: ResolvedSessionScope): string[] {
	const ids: string[] = [];
	const add = (raw: unknown) => {
		if (typeof raw !== "string") return;
		const id = raw.trim();
		if (id.length > 0 && !ids.includes(id)) ids.push(id);
	};
	if (Array.isArray(record.learningContext?.targetNodeIds)) {
		for (const raw of record.learningContext.targetNodeIds) add(raw);
	}
	for (const raw of record.messages) {
		const msg = raw as { role?: string; customType?: string; details?: { propositions?: unknown } | null };
		if (msg.role !== "custom" || msg.customType !== "graph-context") continue;
		const props = msg.details?.propositions;
		if (!Array.isArray(props)) continue;
		for (const item of props) add(isRecord(item) ? item.id : undefined);
	}
	if (scope.source === "nodes") for (const node of scope.targetNodes) add(node.id);
	return ids;
}
function deriveCurrentStep(record: ChatRecord): string | undefined {
	const messages = record.messages as readonly LhMessage[];
	const active = activeProblemOf(messages);
	if (active) return "practice problem is active; wait for the learner's submission";
	const pending = danglingQuestionOf(messages);
	if (pending) return `waiting for the learner's answer to ${pending.tool}`;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant") continue;
		for (let j = message.content.length - 1; j >= 0; j--) {
			const block = message.content[j]!;
			if (block.type !== "toolCall" || (block.name !== "quiz" && block.name !== "explain")) continue;
			const nodeId = (block.arguments as { nodeId?: unknown } | null | undefined)?.nodeId;
			if (typeof nodeId === "string" && nodeId.trim()) {
				const title = record.tree?.nodes.find((node) => node.id === nodeId)?.title;
				return title ? `checking plan node "${title}" (${nodeId})` : `checking plan node ${nodeId}`;
			}
		}
	}
	if (!hasProbeDone(messages)) return "probing the learner's starting point within this scope";
	if (record.tree?.nodes.length) {
		return `teaching the plan's next step within this scope (${record.tree.nodes.length} node(s))`;
	}
	return "teaching the session goal";
}
function evaluateOne(agg: ScopeAggregate, scope: ResolvedSessionScope, record: ChatRecord,
	chains: readonly GraphChain[], crossEdges: readonly CrossScopeEdge[],
	condition: { phase: ScopePhase; canLookup: boolean }, projector: ScopeProjector, now: () => number,
	nodesById: ReadonlyMap<string, GraphNode>): void {
	const currentStep = deriveCurrentStep(record);
	const stepOption = currentStep === undefined ? {} : { currentStep };
	const t0 = now();
	const baseline = buildSessionScopePrompt(scope, stepOption);
	const bMs = now() - t0, t1 = now();
	const projected = projector({
		scope, record, chains, crossEdges, canLookup: condition.canLookup, phase: condition.phase,
		...stepOption,
	});
	const cMs = now() - t1;
	const baseChars = baseline?.length ?? 0, candChars = projected.text?.length ?? 0;
	agg.runs++;
	agg.chars.baseline += baseChars;
	agg.chars.candidate += candChars;
	agg.chars.delta += candChars - baseChars;
	agg.latencyMs.baseline += bMs;
	agg.latencyMs.candidate += cMs;
	agg.roundTrips.baseline++;
	agg.roundTrips.candidate++;
	if (candChars < baseChars) agg.shortened++;
	const visible = new Set(projected.visibleNodeIds);
	const allowed = (id: string) =>
		scope.graphReadable && (scope.allowedNodeIds === null || scope.allowedNodeIds.has(id));
	const roles = roleIds(record, chains, crossEdges);
	const activeTargets = roles.target.filter(allowed);
	const required = activeTargets.length > 0
		? activeTargets
		: scope.targetNodes.map((n) => n.id).filter(allowed);
	const hit = required.filter((id) => visible.has(id)).length;
	agg.targetRecall.required += required.length;
	agg.targetRecall.visible += hit;
	agg.targetRecall.missing += required.length - hit;
	agg.visibleNodeCount.candidate += projected.visibleNodeIds.length;
	agg.visibleNodeCount.max = Math.max(agg.visibleNodeCount.max, projected.visibleNodeIds.length);
	if (projected.manifest.visibleNodeCount !== projected.visibleNodeIds.length) addMissing(agg, "manifest-count-mismatch");
	let forbiddenVisible = 0;
	for (const id of visible) if (!allowed(id)) forbiddenVisible++;
	agg.forbiddenLeak.visibleIds += forbiddenVisible;
	if (forbiddenVisible > 0) addMissing(agg, "unauthorized-visible-node");
	const text = projected.text ?? "";
	const roleHit = (key: "target" | "prerequisite" | "confusion", ids: readonly string[]) => {
		const requiredIds = ids.filter((id) => id.length > 0 && allowed(id));
		const hits = requiredIds.filter((id) => idMentioned(text, id)).length;
		agg.textHits[key].required += requiredIds.length;
		agg.textHits[key].hit += hits;
		agg.textHits[key].missing += requiredIds.length - hits;
	};
	roleHit("target", roles.target);
	roleHit("prerequisite", roles.prerequisite);
	roleHit("confusion", roles.confusion);
	const explicitRequired = explicitSelectionIds(record, scope).filter(allowed);
	const explicitRetained = explicitRequired.filter((id) => idMentioned(text, id)).length;
	agg.explicitSelection.required += explicitRequired.length;
	agg.explicitSelection.retained += explicitRetained;
	agg.explicitSelection.missing += explicitRequired.length - explicitRetained;
	if (explicitRetained < explicitRequired.length) addMissing(agg, "explicit-selection-missing");
	if (projected.text !== undefined) {
		for (const node of nodesById.values()) {
			if (allowed(node.id)) continue;
			const match = nodeMatch(text, node);
			if (!match) continue;
			const baselineMatch = nodeMentioned(baseline ?? "", node);
			agg.forbiddenLeak.textHits++;
			if (baselineMatch) agg.forbiddenLeak.baselineSameHits++;
			else agg.forbiddenLeak.newHits++;
			if (match.exactId) agg.forbiddenLeak.exactIdHits++;
			else agg.forbiddenLeak.substringOnlyHits++;
			agg.forbiddenLeak.locationClasses[classifyForbiddenTemplate(text, match.index)]++;
		}
	}
	if (agg.targetRecall.missing > 0) addMissing(agg, "target-recall-missing");
	const reason = projected.manifest.reason;
	agg.reasonClasses[classifyReason(reason, projected.text)]++;
	if (scope.status === "restricted" || !condition.canLookup) {
		agg.fallback.required++;
		if (reason.trim().length > 0) agg.fallback.withReason++;
		else { agg.fallback.missing++; addMissing(agg, "fallback-reason-missing"); }
	}
}
function finished(agg: ScopeAggregate): ScopeAggregate {
	return {
		...agg,
		latencyMs: {
			baseline: Math.round(agg.latencyMs.baseline * 1000) / 1000,
			candidate: Math.round(agg.latencyMs.candidate * 1000) / 1000,
		},
		missing: [...agg.missing].sort(),
	};
}
const finishAll = (map: Record<string, ScopeAggregate>) =>
	Object.fromEntries(Object.entries(map).map(([k, v]) => [k, finished(v)])) as Record<string, ScopeAggregate>;
const finishConditions = (map: Record<string, ScopeAggregate>) =>
	finishAll(map) as Record<ConditionKey, ScopeAggregate>;

type SyntheticByCount = {
	authorizedNodeCount: number; forbiddenNodeCount: number; scenarios: Record<string, ScopeAggregate>;
};
function makeReport(mode: "real" | "synthetic", conditions: Record<ConditionKey, ScopeAggregate>,
	coverage: { recordsRead: number; evaluated: number; skipped: { material: number; unsupportedKind: number; empty: number }; materialBodyLoaded: false },
	missing: Iterable<string>, synthetic?: {
		nodeCounts: readonly number[]; scenarios: Record<string, ScopeAggregate>; byNodeCount: Record<string, SyntheticByCount>;
	}) {
	const shortened = Object.fromEntries(
		Object.entries(conditions).map(([key, value]) => [key, value.shortened]),
	) as Record<ConditionKey, number>;
	return {
		kind: "phase4-context-scope-compare", mode,
		baseline: "buildSessionScopePrompt", candidate: "projectScopeForPrompt",
		snapshot: { scope: "current-snapshot", historicalPoint: false, recompute: "last-session-state" },
		lookup: {
			assumedLookupConditions: ["planning-lookup", "execution-lookup"],
			actualNoLookupCondition: "execution-no-lookup",
		},
		shortenedByCondition: shortened,
		conditions, ...(synthetic ? { synthetic } : {}), coverage,
		missing: [...new Set(missing)].sort() as MissingCode[],
		checks: {
			readOnly: true, writesPerformed: 0, networkRequests: 0, rawContentInReport: false,
			identifiersInReport: false, hashesInReport: false, tokensMeasured: false,
			tokenFieldsNull: true, realToolRoundTrips: false, teachingFocusFabricated: false,
		},
	};
}
export type ScopeCompareReport = ReturnType<typeof makeReport>;

export function buildScopeCompareReport(source: ReturnType<typeof readScopeSource>, options: {
	projector: ScopeProjector; now?: () => number;
}): ScopeCompareReport {
	const now = options.now ?? (() => performance.now());
	const conditions: Record<string, ScopeAggregate> = Object.fromEntries(CONDITIONS.map((c) => [c.key, emptyAgg()]));
	const missing = new Set<string>(source.missing);
	const skipped = { material: 0, unsupportedKind: 0, empty: 0 };
	const eligible: ChatRecord[] = [];
	for (const record of source.records) {
		if (record.learningContext?.source === "material" || record.learningContext?.material !== undefined) {
			skipped.material++; missing.add("material-sessions-skipped"); continue;
		}
		const kind = record.kind ?? "teach";
		if (kind !== "teach" && kind !== "practice") {
			skipped.unsupportedKind++; missing.add("unsupported-sessions-skipped"); continue;
		}
		if (!Array.isArray(record.messages) || record.messages.length === 0) {
			skipped.empty++; missing.add("empty-sessions-skipped"); continue;
		}
		eligible.push(record);
	}
	const nodesById = new Map(source.graph.nodes.map((node) => [node.id, node]));
	for (const record of eligible) {
		const scope = resolveSessionScope({
			record, graph: { nodes: source.graph.nodes, chains: source.graph.chains },
			curriculum: source.curriculum, tombstones: source.graph.tombstones,
		});
		for (const condition of CONDITIONS) {
			const agg = conditions[condition.key]!;
			evaluateOne(agg, scope, record, source.graph.chains, source.graph.crossEdges, condition, options.projector, now, nodesById);
			for (const code of agg.missing) missing.add(code);
		}
	}
	return makeReport("real", finishConditions(conditions), {
		recordsRead: source.records.length, evaluated: eligible.length, skipped, materialBodyLoaded: false,
	}, missing);
}

export function buildSyntheticScopeReport(options: { projector: ScopeProjector; now?: () => number }): ScopeCompareReport {
	const now = options.now ?? (() => performance.now());
	const conditions: Record<string, ScopeAggregate> = Object.fromEntries(CONDITIONS.map((c) => [c.key, emptyAgg()]));
	const keys = [
		"global-planning", "execution", "combined", "restricted", "explicit-selection", "cross-chapter",
		"prerequisite", "confusion", "unauthorized", "lookup-unavailable",
	] as const;
	const scenarios = Object.fromEntries(keys.map((k) => [k, emptyAgg()])) as Record<(typeof keys)[number], ScopeAggregate>;
	const byNodeCount: Record<string, SyntheticByCount> = {};
	const missing = new Set<string>();
	const stamp = "2026-01-01T00:00:00.000Z";
	const simpleMessages = [{
		id: "m_user", role: "user", content: "synthetic learner message", timestamp: 1,
	}] as unknown as ChatRecord["messages"];
	const problemMessages = (targetIds: string[]) => [
		{ id: "m_user", role: "user", content: "synthetic learner message", timestamp: 1 },
		{
			id: "m_assistant", role: "assistant", timestamp: 2,
			content: [{
				type: "toolCall", id: "call_problem", name: "problem",
				arguments: {
					statement: "Synthetic practice problem", mode: "recall",
					target: targetIds, modelSolution: "Synthetic solution",
				},
			}],
		},
		{
			id: "m_result", role: "toolResult", toolCallId: "call_problem", toolName: "problem",
			content: [{ type: "text", text: "Problem posed" }], details: null, isError: false, timestamp: 3,
		},
	] as unknown as ChatRecord["messages"];
	const mk = (kind: ChatRecord["kind"], learningContext: ChatRecord["learningContext"], messages: ChatRecord["messages"]): ChatRecord => ({
		id: "chat_synthetic", title: "synthetic", createdAt: stamp, updatedAt: stamp,
		version: 3, kind, learningContext, messages,
	});
	for (const count of SYNTHETIC_COUNTS) {
		const ids = Array.from({ length: count }, (_, i) => `n_${i}`);
		const forbiddenId = "forbidden_0";
		const targetId = ids[0]!, prerequisiteId = ids[1]!, confusionId = ids[2]!;
		const authorizedNodes = ids.map((id, i) => ({
			id,
			name: `NODE_${String(i).padStart(4, "0")}_ANCHOR_${"name-part-".repeat(6)}`,
			statement: `STATEMENT_${String(i).padStart(4, "0")}_ANCHOR_${"detail ".repeat(8)}`,
			courseIds: ["c"],
			nodeRole: i < 3 ? "concept" : "supporting",
		})) as unknown as GraphNode[];
		const forbiddenNode = {
			id: forbiddenId, name: `FORBIDDEN_0000_ANCHOR_${"name-part-".repeat(6)}`, statement: `FORBIDDEN_STATEMENT_0000_ANCHOR_${"detail ".repeat(8)}`,
			courseIds: ["other"], nodeRole: "concept",
		} as unknown as GraphNode;
		const nodes = [...authorizedNodes, forbiddenNode];
		const chains = [{
			id: "arg_prereq", premises: [prerequisiteId], conclusion: targetId,
			provenance: [], createdAt: stamp,
		}] as GraphChain[];
		const crossEdges = [{
			id: "ce_confusion", kind: "confusable_with", fromNodeId: targetId, toNodeId: confusionId,
			separatingFeature: "synthetic separator", createdAt: stamp,
		}] as CrossScopeEdge[];
		const curriculum = {
			courses: [{
				courseId: "c", title: "Course", memoryPoolId: "formal_derivation", lifecycle: "active",
				prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9],
			}] as unknown as CourseScope[],
			chapters: [
				{ chapterId: "ch1", courseId: "c", order: 1, title: "Chapter 1", materializationStatus: "materialized", nodeIds: [ids[0]!] },
				{ chapterId: "ch2", courseId: "c", order: 2, title: "Chapter 2", materializationStatus: "materialized", nodeIds: [ids[1]!, ids[2]!] },
			] as NaturalChapter[],
		};
		const courseContext = { courseId: "c", source: "course" as const, goal: "synthetic" };
		const cases: Array<{
			key: (typeof keys)[number]; chat: ChatRecord; cond: (typeof CONDITIONS)[number];
			caseChains: readonly GraphChain[]; caseEdges: readonly CrossScopeEdge[];
		}> = [
			{
				key: "global-planning", cond: CONDITIONS[0]!,
				chat: mk("teach", courseContext, simpleMessages), caseChains: [], caseEdges: [],
			},
			{
				key: "execution", cond: CONDITIONS[1]!,
				chat: mk("practice", courseContext, problemMessages([targetId])), caseChains: [], caseEdges: [],
			},
			{
				key: "combined", cond: CONDITIONS[1]!,
				chat: mk("practice", courseContext, problemMessages([targetId])), caseChains: chains, caseEdges: crossEdges,
			},
			{
				key: "prerequisite", cond: CONDITIONS[1]!,
				chat: mk("practice", courseContext, problemMessages([targetId])), caseChains: chains, caseEdges: [],
			},
			{
				key: "confusion", cond: CONDITIONS[1]!,
				chat: mk("practice", courseContext, problemMessages([targetId])), caseChains: [], caseEdges: crossEdges,
			},
			{
				key: "restricted", cond: CONDITIONS[1]!,
				chat: mk("practice", { courseId: "deleted", source: "course", goal: "synthetic" }, problemMessages([targetId])),
				caseChains: [], caseEdges: [],
			},
			{
				key: "explicit-selection", cond: CONDITIONS[1]!,
				chat: mk("practice", { source: "nodes", targetNodeIds: [targetId], goal: "synthetic" }, problemMessages([targetId])),
				caseChains: [], caseEdges: [],
			},
			{
				key: "cross-chapter", cond: CONDITIONS[1]!,
				chat: mk("practice", { courseId: "c", chapterId: "ch1", source: "course", goal: "synthetic" }, problemMessages([targetId])),
				caseChains: chains, caseEdges: crossEdges,
			},
			{
				key: "unauthorized", cond: CONDITIONS[1]!,
				chat: mk("practice", courseContext, problemMessages([forbiddenId])), caseChains: [], caseEdges: [],
			},
			{
				key: "lookup-unavailable", cond: CONDITIONS[2]!,
				chat: mk("practice", courseContext, problemMessages([targetId])), caseChains: chains, caseEdges: crossEdges,
			},
		];
		const countAggs = Object.fromEntries(keys.map((k) => [k, emptyAgg()])) as Record<(typeof keys)[number], ScopeAggregate>;
		const nodesById = new Map(nodes.map((node) => [node.id, node]));
		for (const item of cases) {
			const scope = resolveSessionScope({ record: item.chat, graph: { nodes, chains: item.caseChains }, curriculum });
			for (const agg of [scenarios[item.key], countAggs[item.key], conditions[item.cond.key]!]) {
				evaluateOne(agg, scope, item.chat, item.caseChains, item.caseEdges, item.cond,
					options.projector, now, nodesById);
				for (const code of agg.missing) missing.add(code);
			}
		}
		byNodeCount[String(count)] = {
			authorizedNodeCount: count,
			forbiddenNodeCount: 1,
			scenarios: finishAll(countAggs),
		};
	}
	const runs = SYNTHETIC_COUNTS.length * keys.length;
	return makeReport("synthetic", finishConditions(conditions), {
		recordsRead: runs, evaluated: runs, skipped: { material: 0, unsupportedKind: 0, empty: 0 }, materialBodyLoaded: false,
	}, missing, { nodeCounts: [...SYNTHETIC_COUNTS], scenarios: finishAll(scenarios), byNodeCount });
}
export async function main(argv: readonly string[]): Promise<number> {
	try {
		const parsed = parseArgs(argv);
		if (parsed.mode === "help") { process.stdout.write(HELP_TEXT); return 0; }
		const report = parsed.mode === "synthetic"
			? buildSyntheticScopeReport({ projector: projectScopeForPrompt })
			: buildScopeCompareReport(readScopeSource({
				source: parsed.source, graph: parsed.graph, courses: parsed.courses,
				maxFiles: parsed.maxFiles, maxBytes: parsed.maxBytes,
			}), { projector: projectScopeForPrompt });
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	} catch (error) {
		const code = error instanceof ContextScopeCompareError || error instanceof ContextReplayCliError ? error.code : "unexpected-error";
		process.stderr.write(`context-scope-compare: ${code}\n`);
		return 1;
	}
}
if (process.argv[1] != null && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	process.exitCode = await main(process.argv.slice(2));
}
