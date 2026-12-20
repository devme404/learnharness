/**
 * Phase 6 tool schema grouping and tool-output recovery
 * (docs/context-optimization-plan.md §11).
 *
 * Two independent, opt-in mechanisms:
 * - Schema grouping (`LH_CONTEXT_TOOL_SCHEMA=1`): keeps every tool object,
 *   description, constraint and example byte-identical while ordering the
 *   registry into stable groups and producing an auditable manifest. No
 *   dynamic discovery or schema shortening is attempted without model
 *   validation.
 * - Output recycling (`LH_CONTEXT_TOOL_OUTPUT=1`): a PURE request-view
 *   transform. Only under explicit capacity pressure does it replace a later
 *   exact duplicate of an earlier model-visible raw tool payload with a
 *   reference carrying a recovery handle. Original messages are never
 *   mutated; proof/source/version details stay attached to the cloned result.
 *   Unknown pressure, uncertain visibility, non-text payloads, unsupported
 *   tools, non-identical content, or failed verification fall back to the
 *   original messages verbatim. Large outputs (including the read 50KB
 *   ceiling) are never silently truncated.
 */

import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	activeCompactionOf,
	COMPACTION_RESERVE_TOKENS,
	keptIndexFor,
} from "../core/compaction.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { observationChannel } from "./usage-observation.ts";

export const TOOL_SCHEMA_ENV = "LH_CONTEXT_TOOL_SCHEMA";
export const TOOL_OUTPUT_ENV = "LH_CONTEXT_TOOL_OUTPUT";

export function toolSchemaGroupingEnabled(): boolean {
	return process.env[TOOL_SCHEMA_ENV] === "1";
}

export function toolOutputRecyclingEnabled(): boolean {
	return process.env[TOOL_OUTPUT_ENV] === "1";
}

// ─── stable schema groups (manifest + optional stable ordering) ──────────────

export const TOOL_SCHEMA_GROUP_ORDER = [
	"questions",
	"planning",
	"teaching",
	"files",
	"jobs",
	"sessions",
	"practice",
	"other",
] as const;

export type ToolSchemaGroupName = (typeof TOOL_SCHEMA_GROUP_ORDER)[number];

const TOOL_SCHEMA_GROUPS: Readonly<Record<string, ToolSchemaGroupName>> = Object.freeze({
	quiz: "questions",
	probe: "questions",
	explain: "questions",
	recall: "questions",
	ask_user_question: "questions",
	plan_init: "planning",
	probe_done: "teaching",
	send_to_user: "teaching",
	read: "files",
	ls: "files",
	find: "files",
	grep: "files",
	show_image: "files",
	research: "jobs",
	pdf: "jobs",
	demo: "jobs",
	visual: "jobs",
	web_search: "jobs",
	web_fetch: "jobs",
	web_fetch_pdf: "jobs",
	pdf_info: "jobs",
	pdf_search: "jobs",
	pdf_extract: "jobs",
	query_sessions: "sessions",
	grep_sessions: "sessions",
	list_sessions: "sessions",
	list_propositions: "sessions",
	find_candidates: "sessions",
	query_learner_anchors: "sessions",
	query_misconception_history: "sessions",
	promote_session_candidates: "sessions",
	problem: "practice",
	conclude: "practice",
	run_lab_probe: "practice",
});

export function toolSchemaGroupOf(name: string): ToolSchemaGroupName {
	return TOOL_SCHEMA_GROUPS[name] ?? "other";
}

/** Order tools by fixed group while preserving each tool's original relative
 * order inside its group and returning the SAME tool references untouched. */
export function groupToolsStable<T extends { name: string }>(tools: readonly T[]): T[] {
	const ordered: T[] = [];
	for (const group of TOOL_SCHEMA_GROUP_ORDER) {
		for (const tool of tools) {
			if (toolSchemaGroupOf(tool.name) === group) ordered.push(tool);
		}
	}
	return ordered;
}

const CONSTRAINT_KEYS = new Set([
	"required",
	"enum",
	"const",
	"anyOf",
	"oneOf",
	"allOf",
	"not",
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"minLength",
	"maxLength",
	"pattern",
	"minItems",
	"maxItems",
	"uniqueItems",
	"additionalProperties",
	"minProperties",
	"maxProperties",
]);

function countConstraints(node: unknown, seen = new Set<object>()): number {
	if (!node || typeof node !== "object") return 0;
	if (seen.has(node)) return 0;
	seen.add(node);
	if (Array.isArray(node)) {
		let total = 0;
		for (const item of node) total += countConstraints(item, seen);
		return total;
	}
	let total = 0;
	for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
		if (CONSTRAINT_KEYS.has(key)) total++;
		if (key === "description" || key === "title" || key === "$comment") continue;
		if (value && typeof value === "object") total += countConstraints(value, seen);
	}
	return total;
}

export interface ToolSchemaStats {
	name: string;
	group: ToolSchemaGroupName;
	descriptionChars: number;
	schemaChars: number;
	constraintCount: number;
	exampleCount: number;
	hasDescriptionExample: boolean;
}

export function toolSchemaStats(tool: Pick<AgentTool<any>, "name" | "description" | "parameters">): ToolSchemaStats {
	const description = typeof tool.description === "string" ? tool.description : "";
	const parameters = tool.parameters ?? null;
	let schemaChars = 0;
	try {
		schemaChars = JSON.stringify(parameters)?.length ?? 0;
	} catch {
		schemaChars = 0;
	}
	const schemaExamples =
		parameters && typeof parameters === "object" && "examples" in (parameters as Record<string, unknown>)
			? (parameters as { examples?: unknown }).examples
			: undefined;
	const exampleCount = Array.isArray(schemaExamples)
		? schemaExamples.length
		: schemaExamples === undefined
			? 0
			: 1;
	return {
		name: tool.name,
		group: toolSchemaGroupOf(tool.name),
		descriptionChars: description.length,
		schemaChars,
		constraintCount: countConstraints(parameters),
		exampleCount,
		hasDescriptionExample: /\bexample\b/i.test(description),
	};
}

export interface ToolSchemaGroupInfo {
	name: ToolSchemaGroupName;
	toolNames: string[];
	schemaChars: number;
	descriptionChars: number;
	constraintCount: number;
	exampleCount: number;
}

export interface ToolSchemaManifest {
	version: 1;
	toolCount: number;
	totalSchemaChars: number;
	totalDescriptionChars: number;
	groups: ToolSchemaGroupInfo[];
}

export function buildToolSchemaManifest(
	tools: readonly Pick<AgentTool<any>, "name" | "description" | "parameters">[],
): ToolSchemaManifest {
	const stats = tools.map((tool) => toolSchemaStats(tool));
	const groups: ToolSchemaGroupInfo[] = TOOL_SCHEMA_GROUP_ORDER.map((name) => {
		const members = stats.filter((entry) => entry.group === name);
		return {
			name,
			toolNames: members.map((entry) => entry.name),
			schemaChars: members.reduce((sum, entry) => sum + entry.schemaChars, 0),
			descriptionChars: members.reduce((sum, entry) => sum + entry.descriptionChars, 0),
			constraintCount: members.reduce((sum, entry) => sum + entry.constraintCount, 0),
			exampleCount: members.reduce(
				(sum, entry) => sum + entry.exampleCount + (entry.hasDescriptionExample ? 1 : 0),
				0,
			),
		};
	});
	return {
		version: 1,
		toolCount: stats.length,
		totalSchemaChars: stats.reduce((sum, entry) => sum + entry.schemaChars, 0),
		totalDescriptionChars: stats.reduce((sum, entry) => sum + entry.descriptionChars, 0),
		groups,
	};
}

// ─── capacity pressure ────────────────────────────────────────────────────────

export type ToolOutputPressure =
	| {
			kind: "tight";
			reason: "model_window";
			estimatedTokens: number;
			limitTokens: number;
	  }
	| { kind: "not_tight"; reason: "model_window" }
	| { kind: "unknown"; reason: "window_unknown" | "estimate_unknown" };

/** Only an explicit, known model window plus a finite estimate may authorize
 * recycling. Unknown windows stay conservative (original payload). */
export function assessToolOutputPressure(
	model: Pick<Model<Api>, "contextWindow" | "maxTokens"> | null | undefined,
	estimatedTokens: number,
): ToolOutputPressure {
	if (!model || !Number.isFinite(model.contextWindow) || model.contextWindow <= 0) {
		return { kind: "unknown", reason: "window_unknown" };
	}
	if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0) {
		return { kind: "unknown", reason: "estimate_unknown" };
	}
	const maxTokens = Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : COMPACTION_RESERVE_TOKENS;
	const reserve = Math.min(COMPACTION_RESERVE_TOKENS, maxTokens);
	const limitTokens = Math.max(1, model.contextWindow - reserve);
	return estimatedTokens > limitTokens
		? { kind: "tight", reason: "model_window", estimatedTokens, limitTokens }
		: { kind: "not_tight", reason: "model_window" };
}

// ─── pure request-view output recycling ──────────────────────────────────────

/** Raw payload tools whose model-facing content has no proof/verdict semantics
 * that could be lost by an exact-duplicate reference. */
const RECYCLABLE_RAW_TOOLS = new Set(["read", "ls", "find", "grep"]);

export interface ToolOutputRecoveryHandle {
	messageId: string | null;
	toolCallId: string;
	toolName: string;
	sourceIndex: number;
}

export interface ToolOutputRecycleEntry {
	toolName: string;
	toolCallId: string;
	messageId: string | null;
	reason: "exact_duplicate_visible_raw_payload";
	originalChars: number;
	recoveryHandle: ToolOutputRecoveryHandle;
	verification: {
		status: "verified";
		originalStillPresent: true;
		identicalPayload: true;
	};
}

export interface ToolOutputRecycleManifest {
	version: 1;
	status: "recycled" | "unchanged" | "fallback";
	reason: string;
	pressure: ToolOutputPressure["kind"];
	inputMessages: number;
	outputMessages: number;
	recycledCount: number;
	originalChars: number;
	projectedChars: number;
	entries: ToolOutputRecycleEntry[];
}

export interface ToolContextManifest {
	version: 1;
	schema: ToolSchemaManifest | null;
	output: ToolOutputRecycleManifest | null;
}

export interface RecycleToolOutputsOptions {
	pressure: ToolOutputPressure;
	/** Omit only at direct pure-call sites: an unknown/non-API channel stays original. */
	provider?: string;
	/** Specific raw built-in names safely registered for this request. */
	allowedToolNames?: readonly string[];
}

export interface RecycleToolOutputsResult {
	messages: AgentMessage[];
	manifest: ToolOutputRecycleManifest;
}

type ToolResultLike = {
	role: "toolResult";
	toolName?: unknown;
	toolCallId?: unknown;
	isError?: unknown;
	content?: unknown;
	id?: unknown;
	details?: unknown;
	[key: string]: unknown;
};

function asToolResult(message: AgentMessage): ToolResultLike | null {
	const record = message as unknown as Record<string, unknown>;
	if (!record || record.role !== "toolResult") return null;
	return record as ToolResultLike;
}

/** Single text content block only: images, mixed blocks, and string content
 * are left untouched rather than risk a lossy projection. */
function singleTextPayload(content: unknown): { text: string; block: Record<string, unknown> } | null {
	if (!Array.isArray(content) || content.length !== 1) return null;
	const block = content[0];
	if (!block || typeof block !== "object") return null;
	const record = block as Record<string, unknown>;
	if (record.type !== "text" || typeof record.text !== "string") return null;
	return { text: record.text, block: record };
}

function visibilityStart(messages: readonly AgentMessage[]): { start: number; uncertain: boolean } {
	const lh = messages as unknown as LhMessage[];
	const hasCompactionMarker = messages.some((message) => {
		const record = message as unknown as { role?: unknown; customType?: unknown };
		return record.role === "custom" && record.customType === "compaction";
	});
	let marker: ReturnType<typeof activeCompactionOf>;
	try {
		marker = activeCompactionOf(lh);
	} catch {
		return { start: 0, uncertain: true };
	}
	if (!marker) return { start: 0, uncertain: hasCompactionMarker };
	const kept = keptIndexFor(lh, marker);
	if (kept < 0) return { start: 0, uncertain: true };
	return { start: kept, uncertain: false };
}

/** Duplicate app message ids or tool-call ids make a recovery handle ambiguous. */
function hasDuplicateIdentifiers(messages: readonly AgentMessage[]): boolean {
	const messageIds = new Set<string>();
	const callIds = new Set<string>();
	const resultIds = new Set<string>();
	for (const message of messages) {
		const record = message as unknown as Record<string, unknown>;
		if (typeof record.id === "string" && record.id.length > 0) {
			if (messageIds.has(record.id)) return true;
			messageIds.add(record.id);
		}
		if (record.role === "assistant" && Array.isArray(record.content)) {
			for (const block of record.content) {
				if (!block || typeof block !== "object") continue;
				const call = block as { type?: unknown; id?: unknown };
				if (call.type !== "toolCall" || typeof call.id !== "string" || call.id.length === 0) continue;
				if (callIds.has(call.id)) return true;
				callIds.add(call.id);
			}
		} else if (record.role === "toolResult" && typeof record.toolCallId === "string" && record.toolCallId.length > 0) {
			if (resultIds.has(record.toolCallId)) return true;
			resultIds.add(record.toolCallId);
		}
	}
	return false;
}

function referenceText(source: {
	toolName: string;
	toolCallId: string;
	messageId: string | null;
}, current: { toolName: string; toolCallId: string }, chars: number): string {
	const messagePart = source.messageId === null ? "" : `, message "${source.messageId}"`;
	return [
		`[Identical raw tool output omitted from this request view; original remains visible earlier.]`,
		`Original source: tool "${source.toolName}", toolCallId "${source.toolCallId}"${messagePart}.`,
		`Current duplicate: tool "${current.toolName}", toolCallId "${current.toolCallId}".`,
		`Original payload: ${chars} characters, retained verbatim in the earlier result and persisted transcript/archive.`,
		`Recoverable reference only: details, provenance, and version fields on this result are unchanged.`,
	].join("\n");
}

function fallbackResult(
	messages: readonly AgentMessage[],
	pressure: ToolOutputPressure,
	status: "unchanged" | "fallback",
	reason: string,
): RecycleToolOutputsResult {
	return {
		messages: messages as AgentMessage[],
		manifest: {
			version: 1,
			status,
			reason,
			pressure: pressure.kind,
			inputMessages: messages.length,
			outputMessages: messages.length,
			recycledCount: 0,
			originalChars: 0,
			projectedChars: 0,
			entries: [],
		},
	};
}

/**
 * Pure, reversible request-view transform. Never mutates `messages` or any
 * nested message object; returns the original array on every fallback/unchanged
 * path. Only exact single-text duplicates from raw-payload tools, when the
 * earlier identical payload is inside the model-visible transcript and the
 * caller confirms capacity pressure, are replaced by a reference. Each
 * replacement keeps all other fields of the cloned result intact.
 */
export function recycleToolOutputs(
	messages: readonly AgentMessage[],
	options: RecycleToolOutputsOptions,
): RecycleToolOutputsResult {
	const pressure = options?.pressure ?? { kind: "unknown" as const, reason: "window_unknown" as const };
	if (pressure.kind === "unknown") return fallbackResult(messages, pressure, "fallback", pressure.reason);
	if (pressure.kind !== "tight") return fallbackResult(messages, pressure, "unchanged", "capacity_not_tight");
	if (options.provider !== undefined) {
		const provider = options.provider;
		if (typeof provider !== "string" || provider.trim().length === 0) {
			return fallbackResult(messages, pressure, "fallback", "provider_unknown");
		}
		const channel = observationChannel(provider);
		if (channel !== "api" && channel !== "custom") {
			return fallbackResult(messages, pressure, "fallback", "channel_unverified");
		}
	}
	if (hasDuplicateIdentifiers(messages)) {
		return fallbackResult(messages, pressure, "fallback", "duplicate_identifier");
	}
	const allowedRawTools = options.allowedToolNames === undefined
		? RECYCLABLE_RAW_TOOLS
		: new Set(options.allowedToolNames.filter((name) => RECYCLABLE_RAW_TOOLS.has(name)));

	const visibility = visibilityStart(messages);
	if (visibility.uncertain) return fallbackResult(messages, pressure, "fallback", "visibility_uncertain");

	const output = messages.slice() as AgentMessage[];
	const firstByPayload = new Map<string, {
		index: number;
		text: string;
		toolName: string;
		toolCallId: string;
		messageId: string | null;
	}>();
	const entries: ToolOutputRecycleEntry[] = [];
	const verifications: Array<{
		sourceIndex: number;
		sourceText: string;
		replacementIndex: number;
		replacementMessage: AgentMessage;
	}> = [];
	let originalChars = 0;
	let projectedChars = 0;

	for (let index = 0; index < messages.length; index++) {
		if (index < visibility.start) continue;
		const result = asToolResult(messages[index]!);
		if (!result || result.isError !== false) continue;
		const toolName = typeof result.toolName === "string" ? result.toolName : "";
		if (!allowedRawTools.has(toolName)) continue;
		const payload = singleTextPayload(result.content);
		if (!payload) continue;
		const toolCallId = typeof result.toolCallId === "string" ? result.toolCallId : "";
		if (!toolCallId) continue;
		const messageId = typeof result.id === "string" && result.id.length > 0 ? result.id : null;
		if (messageId === null) continue;

		const first = firstByPayload.get(payload.text);
		if (!first) {
			firstByPayload.set(payload.text, {
				index,
				text: payload.text,
				toolName,
				toolCallId,
				messageId,
			});
			continue;
		}

		const reference = referenceText(first, { toolName, toolCallId }, payload.text.length);
		// Only replace when the reference actually saves characters; tiny
		// duplicates keep their original text (no noise, no enlargement).
		if (reference.length >= payload.text.length) continue;

		const replacement: ToolResultLike = {
			...result,
			content: [{ ...payload.block, text: reference }],
		};
		output[index] = replacement as unknown as AgentMessage;
		originalChars += payload.text.length;
		projectedChars += reference.length;
		entries.push({
			toolName,
			toolCallId,
			messageId,
			reason: "exact_duplicate_visible_raw_payload",
			originalChars: payload.text.length,
			recoveryHandle: {
				messageId: first.messageId,
				toolCallId: first.toolCallId,
				toolName: first.toolName,
				sourceIndex: first.index,
			},
			verification: {
				status: "verified",
				originalStillPresent: true,
				identicalPayload: true,
			},
		});
		verifications.push({
			sourceIndex: first.index,
			sourceText: first.text,
			replacementIndex: index,
			replacementMessage: output[index]!,
		});
	}

	if (entries.length === 0) {
		return fallbackResult(messages, pressure, "unchanged", "no_redundant_payload");
	}

	// Verify every replacement against the untouched, still-present original.
	for (const check of verifications) {
		const source = messages[check.sourceIndex];
		const sourceResult = source ? asToolResult(source) : null;
		const sourcePayload = sourceResult ? singleTextPayload(sourceResult.content) : null;
		if (
			!source ||
			output[check.sourceIndex] !== source ||
			!sourcePayload ||
			sourcePayload.text !== check.sourceText
		) {
			return fallbackResult(messages, pressure, "fallback", "recovery_verification_failed");
		}
		const replacementResult = asToolResult(check.replacementMessage);
		const replacementPayload = replacementResult ? singleTextPayload(replacementResult.content) : null;
		if (!replacementPayload || replacementPayload.text === check.sourceText) {
			return fallbackResult(messages, pressure, "fallback", "recovery_verification_failed");
		}
		if (check.replacementIndex <= check.sourceIndex) {
			return fallbackResult(messages, pressure, "fallback", "recovery_verification_failed");
		}
	}

	return {
		messages: output,
		manifest: {
			version: 1,
			status: "recycled",
			reason: "exact_duplicate_visible_raw_payload",
			pressure: pressure.kind,
			inputMessages: messages.length,
			outputMessages: output.length,
			recycledCount: entries.length,
			originalChars,
			projectedChars,
			entries,
		},
	};
}
