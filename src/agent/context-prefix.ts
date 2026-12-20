/**
 * Phase 8 (docs/context-optimization-plan.md §13): stable-prefix layout and
 * cache accounting preparation. Pure, in-memory only — no I/O, network,
 * persistence, provider calls or prompt text rewriting.
 *
 * Integration switch is independent and default off: `LH_CONTEXT_PREFIX=1`.
 * When off, callers keep the existing prompt composition unchanged.
 *
 * The builder only partitions already-composed text parts: stable identity/
 * tools and resident rules move ahead of dynamic evidence and temporary
 * overrides while preserving relative order inside each group. Plugin
 * instructions, unknown parts, unknown providers and session-owned channels
 * fall back to the original order and exact text. User/source overrides are
 * caller-resolved effective text; changing them changes the result and the
 * stable-prefix hash immediately. Cache usage keeps absent fields null and
 * separates cache read, cache write, cache-write-1h (subset) and uncached
 * input; no cache-cost assumption or zero fabrication.
 */
import { createHash } from "node:crypto";
import {
	normalizeObservedUsage,
	observationChannel,
	type ObservationChannel,
} from "./usage-observation.ts";

export const CONTEXT_PREFIX_ENV = "LH_CONTEXT_PREFIX";

export function contextPrefixEnabled(): boolean {
	return process.env[CONTEXT_PREFIX_ENV] === "1";
}

export type ContextPrefixPartKind =
	| "identity"
	| "tools"
	| "rules"
	| "evidence"
	| "override"
	| "runtime"
	| "plugin";

const STABLE_KINDS: ReadonlySet<ContextPrefixPartKind> = new Set(["identity", "tools", "rules"]);
const SUFFIX_KINDS: ReadonlySet<ContextPrefixPartKind> = new Set(["evidence", "override", "runtime"]);

export interface ContextPrefixPart {
	kind: ContextPrefixPartKind;
	text: string;
}

/** Distinct per-channel breakpoint policy; never assumes a channel's cache
 *  behavior from another channel. Session-owned channels preserve the caller's
 *  original layout. */
export type ContextPrefixBreakpointMode =
	| "app-prefix"
	| "provider-managed"
	| "cli-owned"
	| "session-owned"
	| "endpoint-unknown";

export interface ContextPrefixProfile {
	channel: ObservationChannel;
	breakpoint: ContextPrefixBreakpointMode;
	optimizeOrder: boolean;
}

const PROFILES: Record<ObservationChannel, Omit<ContextPrefixProfile, "channel">> = {
	api: { breakpoint: "app-prefix", optimizeOrder: true },
	subscription: { breakpoint: "provider-managed", optimizeOrder: true },
	claude_code: { breakpoint: "cli-owned", optimizeOrder: false },
	acp: { breakpoint: "session-owned", optimizeOrder: false },
	custom: { breakpoint: "endpoint-unknown", optimizeOrder: true },
};

export function contextPrefixProfile(provider: string): ContextPrefixProfile {
	if (typeof provider !== "string" || provider.trim().length === 0) {
		return { channel: "api", breakpoint: "endpoint-unknown", optimizeOrder: false };
	}
	const channel = observationChannel(provider);
	return { channel, ...PROFILES[channel] };
}

export type ContextPrefixUsageField = "uncachedInput" | "cacheRead" | "cacheWrite" | "output";

export interface ContextPrefixUsageSummary {
	uncachedInputTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
	cacheWrite1hTokens: number | null;
	outputTokens: number | null;
	/** Prompt total = uncached input + cache read + cache write; null when any
	 *  part is unknown (never treats a missing field as zero). */
	totalPromptTokens: number | null;
	missing: ContextPrefixUsageField[];
}

function finiteNonNegative(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Normalize existing Pi/normalized usage without inventing missing buckets. */
export function summarizeContextPrefixUsage(raw: unknown): ContextPrefixUsageSummary {
	const normalized = normalizeObservedUsage(raw);
	const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : undefined;
	const pick = (value: number | null, alias: unknown): number | null =>
		value !== null ? value : finiteNonNegative(alias);
	const uncachedInputTokens = pick(normalized.inputTokens, record?.inputTokens);
	const cacheReadTokens = pick(normalized.cacheReadTokens, record?.cacheReadTokens);
	const cacheWriteTokens = pick(normalized.cacheWriteTokens, record?.cacheWriteTokens);
	const cacheWrite1hTokens = pick(normalized.cacheWrite1hTokens, record?.cacheWrite1hTokens);
	const outputTokens = pick(normalized.outputTokens, record?.outputTokens);
	const missing: ContextPrefixUsageField[] = [];
	if (uncachedInputTokens === null) missing.push("uncachedInput");
	if (cacheReadTokens === null) missing.push("cacheRead");
	if (cacheWriteTokens === null) missing.push("cacheWrite");
	if (outputTokens === null) missing.push("output");
	const totalPromptTokens = uncachedInputTokens !== null && cacheReadTokens !== null && cacheWriteTokens !== null
		? uncachedInputTokens + cacheReadTokens + cacheWriteTokens
		: null;
	return {
		uncachedInputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		cacheWrite1hTokens,
		outputTokens,
		totalPromptTokens,
		missing,
	};
}

export interface ContextPrefixInput {
	provider: string;
	/** Caller-composed text parts in their current order. Effective override
	 *  text is passed as already-resolved text (never read from disk here). */
	parts: readonly ContextPrefixPart[];
	/** Existing provider usage for this request, if any. */
	usage?: unknown;
}

export type ContextPrefixLayout = "stable-prefix" | "original";
export type ContextPrefixReason =
	| "stable-prefix"
	| "unknown-provider"
	| "channel-preserves-original"
	| "plugin-original-order"
	| "unknown-part-kind";

export interface ContextPrefixResult {
	channel: ObservationChannel;
	breakpoint: ContextPrefixBreakpointMode;
	layout: ContextPrefixLayout;
	reason: ContextPrefixReason;
	reordered: boolean;
	/** Effective prompt text, always an exact join of the input texts. */
	text: string;
	stablePrefix: string;
	suffix: string;
	stablePrefixHash: string | null;
	stablePrefixChars: number;
	/** Whether the actual output starts with the stable prefix text. */
	prefixContiguous: boolean;
	/** Counts of non-empty parts per kind (no text or identifiers). */
	partCounts: Record<ContextPrefixPartKind, number>;
	cacheUsage: ContextPrefixUsageSummary;
}

const SEPARATOR = "\n\n---\n\n";

function joinParts(parts: readonly ContextPrefixPart[]): string {
	return parts.map((part) => part.text).join(SEPARATOR);
}

function hashText(text: string): string | null {
	if (!text) return null;
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function isKnownKind(kind: unknown): kind is ContextPrefixPartKind {
	return STABLE_KINDS.has(kind as ContextPrefixPartKind) || SUFFIX_KINDS.has(kind as ContextPrefixPartKind) || kind === "plugin";
}

function countParts(parts: readonly ContextPrefixPart[]): Record<ContextPrefixPartKind, number> {
	const counts: Record<ContextPrefixPartKind, number> = {
		identity: 0,
		tools: 0,
		rules: 0,
		evidence: 0,
		override: 0,
		runtime: 0,
		plugin: 0,
	};
	for (const part of parts) {
		if (isKnownKind(part.kind)) counts[part.kind] += 1;
	}
	return counts;
}

/** Build the deterministic prefix layout for one already-composed prompt. */
export function buildContextPrefix(input: ContextPrefixInput): ContextPrefixResult {
	const profile = contextPrefixProfile(input.provider);
	const parts = input.parts.filter((part) => typeof part.text === "string" && part.text.length > 0);
	const knownParts = parts.every((part) => isKnownKind(part.kind));
	const hasPlugin = parts.some((part) => part.kind === "plugin");
	const stableParts = parts.filter((part) => STABLE_KINDS.has(part.kind));
	const suffixParts = parts.filter((part) => SUFFIX_KINDS.has(part.kind));
	const stablePrefix = joinParts(stableParts);
	const suffix = joinParts(suffixParts);
	const originalText = joinParts(parts);
	const cacheUsage = summarizeContextPrefixUsage(input.usage);

	let reason: ContextPrefixReason;
	let layout: ContextPrefixLayout;
	let text: string;
	if (typeof input.provider !== "string" || input.provider.trim().length === 0) {
		reason = "unknown-provider";
		layout = "original";
		text = originalText;
	} else if (!knownParts) {
		reason = "unknown-part-kind";
		layout = "original";
		text = originalText;
	} else if (hasPlugin) {
		reason = "plugin-original-order";
		layout = "original";
		text = originalText;
	} else if (!profile.optimizeOrder) {
		reason = "channel-preserves-original";
		layout = "original";
		text = originalText;
	} else {
		reason = "stable-prefix";
		layout = "stable-prefix";
		// Identity/tools/rules keep their relative order; suffix parts keep
		// their original relative order (dynamic evidence, runtime rules,
		// temporary overrides) so priority is never rewritten.
		text = joinParts([...stableParts, ...suffixParts]);
	}
	return {
		channel: profile.channel,
		breakpoint: profile.breakpoint,
		layout,
		reason,
		reordered: text !== originalText,
		text,
		stablePrefix,
		suffix,
		stablePrefixHash: hashText(stablePrefix),
		stablePrefixChars: stablePrefix.length,
		prefixContiguous: stablePrefix.length > 0 && text.startsWith(stablePrefix),
		partCounts: countParts(parts),
		cacheUsage,
	};
}

/** Classify one already-resolved prompt segment path for direct teacher-agent
 *  integration. Only the shared base is identity; all other segments are
 *  resident rules (overrides keep their segment's category). */
export function contextPrefixPartKindForSegment(segmentPath: string): ContextPrefixPartKind {
	return segmentPath === "system-prompt.md" ? "identity" : "rules";
}


export type ContextPrefixStage = "assembly" | "usage";

/** Sanitized observation record: enums, counts, stable-prefix hash and
 *  numeric cache usage only. Never prompt text, overrides, tool prose,
 *  user/chat/session identifiers or provider secrets. */
export interface ContextPrefixManifest {
	version: 1;
	stage: ContextPrefixStage;
	channel: ObservationChannel;
	breakpoint: ContextPrefixBreakpointMode;
	layout: ContextPrefixLayout;
	reason: ContextPrefixReason;
	reordered: boolean;
	stablePrefixHash: string | null;
	stablePrefixChars: number;
	prefixContiguous: boolean;
	partCounts: Record<ContextPrefixPartKind, number>;
	cacheUsage: ContextPrefixUsageSummary;
}

export function contextPrefixManifest(
	result: ContextPrefixResult,
	options: { stage?: ContextPrefixStage; usage?: unknown } = {},
): ContextPrefixManifest {
	return {
		version: 1,
		stage: options.stage ?? "assembly",
		channel: result.channel,
		breakpoint: result.breakpoint,
		layout: result.layout,
		reason: result.reason,
		reordered: result.reordered,
		stablePrefixHash: result.stablePrefixHash,
		stablePrefixChars: result.stablePrefixChars,
		prefixContiguous: result.prefixContiguous,
		partCounts: { ...result.partCounts },
		cacheUsage: summarizeContextPrefixUsage(options.usage),
	};
}
