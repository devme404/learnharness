/**
 * Request footprint — a pure, side-effect-free estimate of the model-visible
 * input request carried by a real Pi context.
 *
 * The input is the context Pi hands to `prepareRequest` (`AgentContext`:
 * `messages` with system/tool declarations in transcript system messages,
 * plus optional executable `tools`). We project the transcript through the
 * app's ONE model-facing seam (`toLlmMessages`) so compaction cuts, marker
 * flattening, failed-assistant drops, dangling-call repair and citation
 * expansion match the wire. Then we partition model-visible text into
 * disjoint buckets (system/tools/history/currentInput/toolResults/side/
 * scope/evidence) plus a separate image modality. Every counted character
 * belongs to exactly one bucket and one character type; totals are additive.
 *
 * Never returned/stored: message text, image payloads, tool-result details,
 * structuredContent, provider metadata or opaque signatures. Only counts,
 * fixed marker codes, category names and caller-supplied role/segment labels
 * leave this module. No I/O, no network, no timers, no mutation.
 *
 * Token estimate is deliberately the app-wide chars/4 heuristic (images use
 * Pi's fixed 4,800-char allowance). Real provider usage is never fabricated:
 * calibration compares the total estimate with actual prompt usage only and
 * marks per-category actuals as unmeasured.
 */
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
	getCurrentSystemMessage,
	getCurrentTools,
	getDeclaredTools,
	getSystemMessageText,
	toToolDeclaration,
	type Message,
	type SystemMessage,
	type Tool,
	type ToolResultMessage,
	type Usage,
} from "@earendil-works/pi-ai";
import { COMPACTED_HISTORY_HEADER } from "./contracts/chat.ts";
import { toLlmMessages } from "./native-messages.ts";

/** Matches Pi's native image allowance (same constant as core/compaction.ts). */
const ESTIMATED_IMAGE_CHARS = 4_800;
const SCOPE_HEADER = "[Session Scope — fixed for this conversation]";
const EVIDENCE_HEADER = "[Recent Evidence]";
const DYNAMIC_SEPARATOR = "\n\n---\n\n";
const SIDE_CONTENT_PREFIX = "Recorded learner–helper conversation update";

export const FOOTPRINT_TEXT_CATEGORIES = [
	"system",
	"tools",
	"history",
	"currentInput",
	"toolResults",
	"side",
	"scope",
	"evidence",
] as const;
export type FootprintTextCategory = (typeof FOOTPRINT_TEXT_CATEGORIES)[number];

export interface CharacterTypeCounts {
	chinese: number;
	english: number;
	formula: number;
	code: number;
	whitespace: number;
	other: number;
	total: number;
}

export interface FootprintBucket {
	chars: number;
	estimatedTokens: number;
	characters: CharacterTypeCounts;
}

export interface RequestFootprintContext {
	/** Pi transcript/context messages (leading system message carries prompt/tools). */
	messages: readonly AgentMessage[];
	/** Optional executable tool set (used only when no system declaration exists). */
	tools?: readonly Tool[] | readonly AgentTool<any>[];
	/** Optional Pi `Context` shorthand; normalized ahead of messages when present. */
	systemPrompt?: string;
}

export interface RequestFootprintOptions {
	/** Optional current role label for grouping/calibration (e.g. teacher). */
	role?: string;
	/** Optional builder-reported text-segment lengths (UTF-16 chars), checked
	 *  against measured buckets; mismatches become explicit marker codes. */
	segmentLengths?: Partial<Record<FootprintTextCategory, number>>;
}

export interface RequestFootprint {
	role: string | null;
	system: FootprintBucket;
	tools: FootprintBucket;
	history: FootprintBucket;
	currentInput: FootprintBucket;
	toolResults: FootprintBucket;
	side: FootprintBucket;
	scope: FootprintBucket;
	evidence: FootprintBucket;
	images: { count: number; estimatedChars: number; estimatedTokens: number };
	total: { chars: number; estimatedImageChars: number; estimatedChars: number; estimatedTokens: number };
	characters: CharacterTypeCounts;
	unclassified: { unknownRoles: number; unknownContentBlocks: number; unknownSystemBlocks: number };
	/** Fixed-code markers for excluded, approximated or indistinguishable data. */
	markers: string[];
	builder: {
		role: string | null;
		segmentLengths: Partial<Record<FootprintTextCategory, number>> | null;
		mismatches: FootprintTextCategory[];
	};
}

export interface FootprintUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	/** Normalized CallUsage field aliases are accepted as fallbacks. */
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	totalTokens?: number;
	reasoning?: number;
}

export interface FootprintCalibration {
	estimatedPromptTokens: number;
	actualPromptTokens: number | null;
	signedErrorTokens: number | null;
	absoluteErrorTokens: number | null;
	signedRelativeError: number | null;
	absoluteRelativeError: number | null;
	/** True only for the total: providers do not report actual usage per bucket. */
	perCategoryMeasured: false;
	missing: string[];
}

export interface FootprintCalibrationSample {
	footprint: RequestFootprint;
	usage?: FootprintUsage | null;
	/** Optional grouping label; defaults to footprint.role or "unknown". */
	group?: string;
}

export interface FootprintCalibrationGroup {
	samples: number;
	measured: number;
	missing: number;
	estimatedPromptTokens: number;
	actualPromptTokens: number;
	signedRelativeError: number | null;
	absoluteRelativeError: number | null;
	p50AbsoluteRelativeError: number | null;
	p90AbsoluteRelativeError: number | null;
	perCategoryMeasured: false;
	missingReasons: Record<string, number>;
}

export interface FootprintCalibrationSummary {
	samples: number;
	measured: number;
	missing: number;
	groups: Record<string, FootprintCalibrationGroup>;
	perCategoryMeasured: false;
}

const CHARACTER_KEYS = ["chinese", "english", "formula", "code", "whitespace", "other"] as const;
type CharacterKey = (typeof CHARACTER_KEYS)[number];

function zeroCharacters(): CharacterTypeCounts {
	return { chinese: 0, english: 0, formula: 0, code: 0, whitespace: 0, other: 0, total: 0 };
}

function isChineseCode(code: number): boolean {
	return (
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0x20000 && code <= 0x2ebef) ||
		(code >= 0x3000 && code <= 0x303f) ||
		(code >= 0x3040 && code <= 0x30ff) ||
		(code >= 0xac00 && code <= 0xd7af) ||
		(code >= 0xff00 && code <= 0xffef)
	);
}

function isEnglishCode(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function matchMath(text: string, start: number): { end: number } | null {
	const rest = text.slice(start, start + 2);
	if (rest === "$$") {
		const close = text.indexOf("$$", start + 2);
		return close === -1 ? null : { end: close + 2 };
	}
	if (rest === "\\[") {
		const close = text.indexOf("\\]", start + 2);
		return close === -1 ? null : { end: close + 2 };
	}
	if (rest === "\\(") {
		const close = text.indexOf("\\)", start + 2);
		return close === -1 ? null : { end: close + 2 };
	}
	if (text[start] === "$" && (start === 0 || text[start - 1] !== "\\")) {
		const next = text[start + 1];
		if (!next || /\s/.test(next)) return null;
		const lineEnd = text.indexOf("\n", start + 1);
		const limit = lineEnd === -1 ? text.length : lineEnd;
		for (let i = start + 1; i < limit; i++) {
			if (text[i] === "$" && text[i - 1] !== "\\") {
				if (i > start + 1 && !/\s/.test(text[i - 1]!)) return { end: i + 1 };
				return null;
			}
		}
	}
	return null;
}

/** Count exclusive character types in a string. No text is retained. */
export function countCharacterTypes(text: string): CharacterTypeCounts {
	const counts = zeroCharacters();
	const add = (kind: CharacterKey, length: number) => {
		counts[kind] += length;
		counts.total += length;
	};
	let i = 0;
	while (i < text.length) {
		if (text.startsWith("```", i)) {
			const close = text.indexOf("```", i + 3);
			const end = close === -1 ? text.length : close + 3;
			add("code", end - i);
			i = end;
			continue;
		}
		if (text[i] === "`") {
			const lineEnd = text.indexOf("\n", i + 1);
			const limit = lineEnd === -1 ? text.length : lineEnd;
			const close = text.indexOf("`", i + 1);
			if (close !== -1 && close < limit) {
				add("code", close + 1 - i);
				i = close + 1;
				continue;
			}
		}
		const math = matchMath(text, i);
		if (math) {
			add("formula", math.end - i);
			i = math.end;
			continue;
		}
		const ch = text[i]!;
		const code = text.codePointAt(i)!;
		if (/\s/.test(ch)) add("whitespace", 1);
		else if (isChineseCode(code)) add("chinese", 1);
		else if (isEnglishCode(code)) add("english", 1);
		else add("other", 1);
		i++;
	}
	return counts;
}

interface MutableBucket {
	chars: number;
	characters: CharacterTypeCounts;
}

function zeroBucket(): MutableBucket {
	return { chars: 0, characters: zeroCharacters() };
}

function addCounts(target: CharacterTypeCounts, source: CharacterTypeCounts): void {
	for (const key of CHARACTER_KEYS) target[key] += source[key];
	target.total += source.total;
}

function addText(bucket: MutableBucket, text: string): void {
	if (!text) return;
	bucket.chars += text.length;
	addCounts(bucket.characters, countCharacterTypes(text));
}

function cloneCharacters(source: CharacterTypeCounts): CharacterTypeCounts {
	return { ...source };
}

function finalizeBucket(bucket: MutableBucket): FootprintBucket {
	return {
		chars: bucket.chars,
		estimatedTokens: Math.ceil(bucket.chars / 4),
		characters: cloneCharacters(bucket.characters),
	};
}

/** Locate a header only at the start of a line. */
function lineStartIndex(text: string, header: string): number {
	let from = 0;
	while (from <= text.length) {
		const index = text.indexOf(header, from);
		if (index === -1) return -1;
		if (index === 0 || text[index - 1] === "\n") return index;
		from = index + 1;
	}
	return -1;
}

function splitSystemText(text: string): Array<{ category: "system" | "scope" | "evidence"; text: string }> {
	if (!text) return [];
	const ranges: Array<{ start: number; end: number; category: "scope" | "evidence" }> = [];
	const scopeStart = lineStartIndex(text, SCOPE_HEADER);
	if (scopeStart !== -1) {
		const sep = text.indexOf(DYNAMIC_SEPARATOR, scopeStart + SCOPE_HEADER.length);
		const end = sep === -1 ? text.length : sep;
		ranges.push({ start: scopeStart, end, category: "scope" });
	}
	const evidenceStart = lineStartIndex(text, EVIDENCE_HEADER);
	if (evidenceStart !== -1 && !ranges.some((range) => evidenceStart >= range.start && evidenceStart < range.end)) {
		// Real dynamic notes append evidence last; keep the whole tail so an
		// excerpt containing the separator is never split out of evidence.
		ranges.push({ start: evidenceStart, end: text.length, category: "evidence" });
	}
	ranges.sort((a, b) => a.start - b.start);
	const out: Array<{ category: "system" | "scope" | "evidence"; text: string }> = [];
	let cursor = 0;
	for (const range of ranges) {
		if (range.start > cursor) out.push({ category: "system", text: text.slice(cursor, range.start) });
		out.push({ category: range.category, text: text.slice(range.start, range.end) });
		cursor = range.end;
	}
	if (cursor < text.length) out.push({ category: "system", text: text.slice(cursor) });
	return out;
}

function originOf(message: unknown): { role?: string; customType?: string } {
	const value = message as { role?: unknown; customType?: unknown } | null | undefined;
	return {
		role: typeof value?.role === "string" ? value.role : undefined,
		customType: typeof value?.customType === "string" ? value.customType : undefined,
	};
}

function messageText(message: Message): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

function isToolResult(message: Message): message is ToolResultMessage {
	return (message as { role?: string }).role === "toolResult";
}

function buildRawMessages(context: RequestFootprintContext): AgentMessage[] {
	const messages = Array.isArray(context.messages) ? [...context.messages] : [];
	const leadingSystem = (messages[0] as { role?: string } | undefined)?.role === "system";
	const rawTools = context.tools as readonly Tool[] | undefined;
	const declarations = rawTools?.length ? rawTools.map((tool) => toToolDeclaration(tool)) : undefined;
	if (context.systemPrompt !== undefined) {
		const system: SystemMessage = {
			role: "system",
			content: context.systemPrompt,
			...(declarations?.length ? { toolsAdded: declarations } : {}),
			timestamp: 0,
		};
		return [system as AgentMessage, ...messages];
	}
	if (!leadingSystem && declarations?.length) {
		const system: SystemMessage = {
			role: "system",
			content: "",
			toolsAdded: declarations,
			timestamp: 0,
		};
		return [system as AgentMessage, ...messages];
	}
	return messages;
}

/** Measure one Pi request context as disjoint, additive footprint buckets. */
export function measureRequestFootprint(
	context: RequestFootprintContext,
	options: RequestFootprintOptions = {},
): RequestFootprint {
	const rawMessages = buildRawMessages(context);
	const markers = new Set<string>();
	const buckets: Record<FootprintTextCategory, MutableBucket> = {
		system: zeroBucket(),
		tools: zeroBucket(),
		history: zeroBucket(),
		currentInput: zeroBucket(),
		toolResults: zeroBucket(),
		side: zeroBucket(),
		scope: zeroBucket(),
		evidence: zeroBucket(),
	};

	// Record UI-only marker presence before toLlmMessages filters them.
	for (const message of rawMessages) {
		const origin = originOf(message);
		if (
			origin.customType === "plan-block" ||
			origin.customType === "problem-dismissed" ||
			origin.customType === "problem-dismissal-undone"
		) {
			markers.add("ui-only-markers-excluded");
		}
	}

	// Tag timestamps with unique sentinels so projected wire messages can be
	// traced back to their source role/custom type without touching content.
	const originByStamp = new Map<number, { role?: string; customType?: string }>();
	const tagged = rawMessages.map((message, index) => {
		const stamp = -(index + 1);
		originByStamp.set(stamp, originOf(message));
		if (!message || typeof message !== "object") {
			return { role: "custom", content: "", timestamp: stamp } as unknown as AgentMessage;
		}
		return { ...(message as Record<string, unknown>), timestamp: stamp } as unknown as AgentMessage;
	});
	const rawProjected = toLlmMessages(tagged) as Message[];
	const rawOrigins = rawProjected.map((message) => {
		const stamp = (message as { timestamp?: unknown }).timestamp;
		return typeof stamp === "number"
			? originByStamp.get(stamp) ?? originOf(message)
			: originOf(message);
	});
	// Pi's provider conversion drops error/aborted assistant generations (they
	// carry no wire content), so the effective request excludes them too.
	const projected: Message[] = [];
	const origins: Array<{ role?: string; customType?: string }> = [];
	for (let i = 0; i < rawProjected.length; i++) {
		const message = rawProjected[i]!;
		if (message.role === "assistant") {
			const stopReason = (message as { stopReason?: unknown }).stopReason;
			if (stopReason === "error" || stopReason === "aborted") {
				markers.add("failed-assistant-excluded");
				continue;
			}
		}
		projected.push(message);
		origins.push(rawOrigins[i]!);
	}

	let unknownRoles = 0;
	let unknownContentBlocks = 0;
	let unknownSystemBlocks = 0;
	let imageCount = 0;
	let sawOpaqueSignature = false;

	const systemMessages = projected.filter((message) => message.role === "system") as SystemMessage[];
	for (const message of systemMessages) {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (block && typeof block === "object" && (block as { type?: unknown }).type !== "text") {
				const type = (block as { type?: unknown }).type;
				if (type === "image") imageCount++;
				else unknownSystemBlocks++;
			}
		}
	}

	// Effective system prompt + sections, split into scope/evidence/remainder.
	const currentSystem = getCurrentSystemMessage(systemMessages);
	const systemText = currentSystem ? getSystemMessageText(currentSystem) : "";
	for (const piece of splitSystemText(systemText)) addText(buckets[piece.category], piece.text);

	// Effective tool declarations: system replay is authoritative; fall back to
	// context.tools only when transcript declares no tools at all.
	let tools = getCurrentTools(systemMessages);
	const declaredTools = getDeclaredTools(systemMessages);
	if (declaredTools.length === 0 && context.tools?.length) {
		tools = (context.tools as readonly Tool[]).map((tool) => toToolDeclaration(tool));
		markers.add("tool-schema-from-context-fallback");
	}
	if (tools.length > 0) {
		try {
			addText(buckets.tools, JSON.stringify(tools));
			markers.add("provider-tool-wrapper-not-included");
		} catch {
			markers.add("tool-schema-serialization-failed");
		}
	}

	const isSide = (message: Message, origin: { customType?: string }): boolean =>
		origin.customType === "side-question" ||
		origin.customType === "side-question-told" ||
		message.role === "user" && messageText(message).startsWith(SIDE_CONTENT_PREFIX);
	const isCompactionHead = (message: Message, origin: { customType?: string }): boolean =>
		origin.customType === "compaction" ||
		(message.role === "user" && messageText(message).startsWith(COMPACTED_HISTORY_HEADER));

	// The newest non-side, non-summary user message is the current input.
	let currentInputIndex = -1;
	for (let i = 0; i < projected.length; i++) {
		const message = projected[i]!;
		const origin = origins[i]!;
		if (message.role !== "user") continue;
		if (isSide(message, origin) || isCompactionHead(message, origin)) continue;
		currentInputIndex = i;
	}

	const addContent = (category: FootprintTextCategory, content: unknown): void => {
		const bucket = buckets[category];
		if (typeof content === "string") {
			addText(bucket, content);
			return;
		}
		if (!Array.isArray(content)) return;
		for (const block of content) {
			if (typeof block === "string") {
				addText(bucket, block);
				continue;
			}
			if (!block || typeof block !== "object") continue;
			const typed = block as {
				type?: unknown;
				text?: unknown;
				thinking?: unknown;
				thinkingSignature?: unknown;
				redacted?: unknown;
				name?: unknown;
				arguments?: unknown;
				argumentsError?: unknown;
				thoughtSignature?: unknown;
				data?: unknown;
			};
			if (typed.type === "text") {
				if (typeof typed.text === "string") addText(bucket, typed.text);
			} else if (typed.type === "thinking") {
				if (typeof typed.thinking === "string") addText(bucket, typed.thinking);
				if (typeof typed.thinkingSignature === "string" && typed.thinkingSignature.length > 0) sawOpaqueSignature = true;
				if (typed.redacted === true) sawOpaqueSignature = true;
			} else if (typed.type === "image") {
				imageCount++;
			} else if (typed.type === "toolCall") {
				if (typeof typed.name === "string") addText(bucket, typed.name);
				try {
					addText(bucket, JSON.stringify(typed.arguments ?? {}));
				} catch {
					markers.add("tool-arguments-serialization-failed");
				}
				if (typeof typed.argumentsError === "string") addText(bucket, typed.argumentsError);
				if (typeof typed.thoughtSignature === "string" && typed.thoughtSignature.length > 0) sawOpaqueSignature = true;
			} else if (typeof typed.text === "string") {
				addText(bucket, typed.text);
				unknownContentBlocks++;
				markers.add("unknown-content-block");
			} else {
				unknownContentBlocks++;
				markers.add("unknown-content-block");
			}
		}
	};

	for (let i = 0; i < projected.length; i++) {
		const message = projected[i]!;
		const origin = origins[i]!;
		if (message.role === "system") continue;
		let category: FootprintTextCategory;
		if (isSide(message, origin)) {
			category = "side";
		} else if (isToolResult(message)) {
			category = "toolResults";
			if ((message as { details?: unknown }).details !== undefined) markers.add("tool-details-excluded");
			if ((message as { structuredContent?: unknown }).structuredContent !== undefined) markers.add("structured-content-excluded");
		} else if (message.role === "user" && i === currentInputIndex) {
			category = "currentInput";
		} else if (message.role === "user" || message.role === "assistant") {
			category = "history";
		} else {
			category = "history";
			unknownRoles++;
			markers.add("unknown-message-role");
		}
		addContent(category, (message as { content?: unknown }).content);
	}

	if (imageCount > 0) markers.add("image-token-fixed-allowance");
	if (sawOpaqueSignature) markers.add("opaque-signatures-not-counted");

	const finalized = {
		system: finalizeBucket(buckets.system),
		tools: finalizeBucket(buckets.tools),
		history: finalizeBucket(buckets.history),
		currentInput: finalizeBucket(buckets.currentInput),
		toolResults: finalizeBucket(buckets.toolResults),
		side: finalizeBucket(buckets.side),
		scope: finalizeBucket(buckets.scope),
		evidence: finalizeBucket(buckets.evidence),
	};
	const characters = zeroCharacters();
	for (const category of FOOTPRINT_TEXT_CATEGORIES) addCounts(characters, finalized[category].characters);
	const textChars = FOOTPRINT_TEXT_CATEGORIES.reduce((sum, category) => sum + finalized[category].chars, 0);
	const images = {
		count: imageCount,
		estimatedChars: imageCount * ESTIMATED_IMAGE_CHARS,
		estimatedTokens: Math.ceil((imageCount * ESTIMATED_IMAGE_CHARS) / 4),
	};
	const estimatedChars = textChars + images.estimatedChars;
	const estimatedTokens =
		FOOTPRINT_TEXT_CATEGORIES.reduce((sum, category) => sum + finalized[category].estimatedTokens, 0) +
		images.estimatedTokens;

	const role = typeof options.role === "string" && options.role.length > 0 ? options.role : null;
	const normalizedSegmentLengths: Partial<Record<FootprintTextCategory, number>> | null =
		options.segmentLengths ? { ...options.segmentLengths } : null;
	const mismatches: FootprintTextCategory[] = [];
	if (normalizedSegmentLengths) {
		for (const category of FOOTPRINT_TEXT_CATEGORIES) {
			if (!(category in normalizedSegmentLengths)) continue;
			const expected = normalizedSegmentLengths[category];
			if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0) {
				markers.add(`builder-length-invalid:${category}`);
				continue;
			}
			if (finalized[category].chars !== expected) {
				mismatches.push(category);
				markers.add(`builder-length-mismatch:${category}`);
			}
		}
	}

	return {
		role,
		...finalized,
		images,
		total: { chars: textChars, estimatedImageChars: images.estimatedChars, estimatedChars, estimatedTokens },
		characters,
		unclassified: { unknownRoles, unknownContentBlocks, unknownSystemBlocks },
		markers: [...markers].sort(),
		builder: { role, segmentLengths: normalizedSegmentLengths, mismatches },
	};
}

function finiteNonNegative(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Compare a footprint's total estimate with real Pi Usage prompt tokens.
 * Prompt tokens = input + cacheRead + cacheWrite (disjoint; output/reasoning
 * excluded). Missing or invalid usage fields stay explicit as missing. */
export function calibrateRequestFootprint(
	footprint: RequestFootprint,
	usage?: FootprintUsage | null,
): FootprintCalibration {
	const estimatedPromptTokens = footprint.total.estimatedTokens;
	const missing: string[] = [];
	if (!usage) missing.push("usage");
	const input = finiteNonNegative(usage?.input ?? usage?.inputTokens);
	const cacheRead = finiteNonNegative(usage?.cacheRead ?? usage?.cacheReadTokens);
	const cacheWrite = finiteNonNegative(usage?.cacheWrite ?? usage?.cacheWriteTokens);
	if (usage) {
		if (input === null) missing.push("input");
		if (cacheRead === null) missing.push("cacheRead");
		if (cacheWrite === null) missing.push("cacheWrite");
	}
	const actualPromptTokens = missing.length === 0 ? input! + cacheRead! + cacheWrite! : null;
	if (actualPromptTokens === null) {
		return {
			estimatedPromptTokens,
			actualPromptTokens: null,
			signedErrorTokens: null,
			absoluteErrorTokens: null,
			signedRelativeError: null,
			absoluteRelativeError: null,
			perCategoryMeasured: false,
			missing,
		};
	}
	const signedErrorTokens = estimatedPromptTokens - actualPromptTokens;
	const absoluteErrorTokens = Math.abs(signedErrorTokens);
	const signedRelativeError = actualPromptTokens > 0 ? signedErrorTokens / actualPromptTokens : null;
	return {
		estimatedPromptTokens,
		actualPromptTokens,
		signedErrorTokens,
		absoluteErrorTokens,
		signedRelativeError,
		absoluteRelativeError: signedRelativeError === null ? null : Math.abs(signedRelativeError),
		perCategoryMeasured: false,
		missing: [],
	};
}

function percentile(sorted: readonly number[], p: number): number | null {
	if (sorted.length === 0) return null;
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
	return sorted[index]!;
}

/** Group calibration errors by role/group; only actual usage totals are used. */
export function summarizeFootprintCalibration(
	samples: readonly FootprintCalibrationSample[],
): FootprintCalibrationSummary {
	const groups = new Map<
		string,
		{
			samples: number;
			measured: number;
			missing: number;
			estimated: number;
			actual: number;
			absRelativeErrors: number[];
			missingReasons: Map<string, number>;
		}
	>();
	let measured = 0;
	let missing = 0;
	for (const sample of samples) {
		const rawGroup = sample.group ?? sample.footprint.role ?? "unknown";
		const group = rawGroup.length > 0 ? rawGroup : "unknown";
		const entry = groups.get(group) ?? {
			samples: 0,
			measured: 0,
			missing: 0,
			estimated: 0,
			actual: 0,
			absRelativeErrors: [],
			missingReasons: new Map<string, number>(),
		};
		groups.set(group, entry);
		entry.samples++;
		const calibration = calibrateRequestFootprint(sample.footprint, sample.usage);
		if (calibration.actualPromptTokens === null) {
			entry.missing++;
			missing++;
			for (const reason of calibration.missing) {
				entry.missingReasons.set(reason, (entry.missingReasons.get(reason) ?? 0) + 1);
			}
			continue;
		}
		entry.measured++;
		measured++;
		entry.estimated += calibration.estimatedPromptTokens;
		entry.actual += calibration.actualPromptTokens;
		if (calibration.absoluteRelativeError !== null) entry.absRelativeErrors.push(calibration.absoluteRelativeError);
	}
	const resultGroups: Record<string, FootprintCalibrationGroup> = {};
	for (const [name, entry] of groups) {
		const sorted = [...entry.absRelativeErrors].sort((a, b) => a - b);
		const signedRelativeError = entry.actual > 0 ? (entry.estimated - entry.actual) / entry.actual : null;
		resultGroups[name] = {
			samples: entry.samples,
			measured: entry.measured,
			missing: entry.missing,
			estimatedPromptTokens: entry.estimated,
			actualPromptTokens: entry.actual,
			signedRelativeError,
			absoluteRelativeError: signedRelativeError === null ? null : Math.abs(signedRelativeError),
			p50AbsoluteRelativeError: percentile(sorted, 0.5),
			p90AbsoluteRelativeError: percentile(sorted, 0.9),
			perCategoryMeasured: false,
			missingReasons: Object.fromEntries([...entry.missingReasons.entries()].sort(([a], [b]) => a.localeCompare(b))),
		};
	}
	return {
		samples: samples.length,
		measured,
		missing,
		groups: resultGroups,
		perCategoryMeasured: false,
	};
}

/** Usage type compatibility hook (compile-time only). */
export type FootprintPiUsage = Pick<Usage, "input" | "cacheRead" | "cacheWrite" | "output" | "totalTokens">;
