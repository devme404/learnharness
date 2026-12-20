/**
 * Phase 7 (default off): deterministic side-chat intent classification and
 * public-context boundary selection. It never calls a model, never fetches
 * files or other sessions, and only selects from the existing spoiler-safe
 * public lesson projection. Ambiguous or incomplete cases expand to the full
 * already-authorized public lesson (the original behavior).
 */

import type { SideChatThread } from "./contracts/chat.ts";
import type { LhMessage } from "./native-messages.ts";
import { citationsToReadableText } from "./citations.ts";
import { sideChatLessonUnits, sideSegmentId, type SideChatLessonBlock } from "./side-chat.ts";

export type SideChatIntent = "wording" | "formula" | "proof" | "review" | "comparison" | "practice" | "summary";
export type SideChatContextChannel = "ordinary" | "acp";
export type SideChatSelectionReason =
	| "selected"
	| "expanded_for_intent"
	| "expanded_insufficient_anchor"
	| "expanded_insufficient_context"
	| "expanded_unclassified";

export interface SideChatLessonSelection {
	intent: SideChatIntent | "general";
	mode: "selected" | "expanded";
	reason: SideChatSelectionReason;
	start: number;
	allBlocks: readonly SideChatLessonBlock[];
	selectedBlocks: readonly SideChatLessonBlock[];
	text: string;
}

/** Independent default-off switches for ordinary and native/ACP side chats. */
export function sideChatContextOptimizationEnabled(channel: SideChatContextChannel): boolean {
	if (typeof process === "undefined") return false;
	return channel === "ordinary" ? process.env?.LH_CONTEXT_SIDE_CHAT === "1" : process.env?.LH_CONTEXT_SIDE_CHAT_ACP === "1";
}

const INTENT_PATTERNS: ReadonlyArray<readonly [SideChatIntent, RegExp]> = [
	["summary", /总结|概括|小结|要点|概览|梳理|回顾一下|summar(?:y|ize)|recap|overview|outline|tl;?dr/gi],
	["review", /回顾|复习|温习|之前|前面|刚才|上节|记得|学过|之前讲过|earlier|previous|recall|review|remember|last time|before/gi],
	["comparison", /比较|区别|不同点|相同点|对比|相比|异同|compare|comparison|difference|differ|versus|\bvs\.?\b|similar|contrast/gi],
	["proof", /证明|推导|求证|论证|为什么成立|为何成立|成立吗|why is .* true|prove|proof|derive|derivation|justify|show that/gi],
	["formula", /公式|方程|等式|表达式|化简|展开|因式分解|代入|符号|记号|formula|equation|expression|simplify|expand|factor|notation|symbol|variable/gi],
	["wording", /什么意思|意思是|含义|词句|措辞|翻译|这句话|这个短语|这个术语|怎么理解这句|what does .* mean|meaning|definition|define|wording|phrase|translate|\bmean\b/gi],
	["practice", /练习|题目|这题|这道题|做题|提示|思路|下一步|卡住|不会做|怎么解|如何解|答案对吗|检查我的|problem|exercise|practice|hint|nudge|stuck|next step|solve|my answer|is this right/gi],
];

export function classifySideChatIntent(text: string): SideChatIntent | "general" {
	const normalized = text.normalize("NFKC").trim();
	if (!normalized) return "general";
	let best: { intent: SideChatIntent; score: number } | undefined;
	for (const [intent, pattern] of INTENT_PATTERNS) {
		const matches = normalized.match(new RegExp(pattern.source, pattern.flags));
		const score = matches?.length ?? 0;
		if (score > 0 && (!best || score > best.score)) best = { intent, score };
	}
	return best?.intent ?? "general";
}

function renderBlocks(blocks: readonly SideChatLessonBlock[]): string {
	return citationsToReadableText(blocks.map((block) => block.text).join("\n\n"));
}

const COMPARISON_STOP = new Set([
	"a", "an", "the", "and", "or", "to", "of", "in", "on", "is", "are", "what", "how", "why", "this", "that", "these", "those",
	"compare", "comparison", "difference", "differ", "versus", "similar", "same", "contrast", "between",
	"这个", "那个", "什么", "怎么", "为什么", "比较", "区别", "不同", "相同", "对比", "相比", "异同", "一下", "请问",
	"我们", "它们", "以及", "还是", "可以", "这里", "那里", "意思", "如果", "因为", "所以", "但是", "两个", "二者",
]);

function comparisonTerms(text: string): string[] {
	const lower = text.normalize("NFKC").toLowerCase();
	const out = new Set<string>();
	for (const word of lower.match(/[a-z][a-z0-9_]{2,}/g) ?? []) if (!COMPARISON_STOP.has(word)) out.add(word);
	for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
		for (let i = 0; i + 1 < run.length; i++) {
			const gram = run.slice(i, i + 2);
			if (!COMPARISON_STOP.has(gram)) out.add(gram);
		}
	}
	return [...out];
}

/** Select a deterministic public window for the latest side question. */
export function selectSideChatLesson(
	messages: readonly LhMessage[],
	thread: SideChatThread,
	options: { conservativeCut?: boolean; intent?: SideChatIntent | "general" } = {},
): SideChatLessonSelection {
	const { start, blocks } = sideChatLessonUnits(messages, options.conservativeCut === true);
	const allBlocks = [...blocks];
	const lastUser = [...thread.messages].reverse().find((message) => message.role === "user");
	const intent = options.intent ?? classifySideChatIntent(lastUser?.text ?? "");
	const expanded = (reason: SideChatSelectionReason): SideChatLessonSelection => ({
		intent, mode: "expanded", reason, start, allBlocks, selectedBlocks: allBlocks, text: renderBlocks(allBlocks),
	});
	if (allBlocks.length === 0) return expanded("expanded_insufficient_context");
	if (intent === "general") return expanded("expanded_unclassified");
	if (intent === "review" || intent === "summary") return expanded("expanded_for_intent");

	const anchorIndex = messages.findIndex((message) => message.id === thread.anchor.messageId);
	if (anchorIndex < 0) return expanded("expanded_insufficient_anchor");
	const anchorBlocks = allBlocks.filter((block) => block.index === anchorIndex && block.kind !== "history");
	if (anchorBlocks.length === 0) return expanded("expanded_insufficient_anchor");

	const nonHistory = allBlocks.filter((block) => block.kind !== "history");
	const anchorMessage = messages[anchorIndex]!;
	const anchorSegment = sideSegmentId(messages, anchorMessage.id);
	const segmentBlocks = anchorSegment
		? nonHistory.filter((block) => {
			const message = messages[block.index];
			return !!message && sideSegmentId(messages, message.id) === anchorSegment;
		})
		: [];
	const selected = new Set<SideChatLessonBlock>(anchorBlocks);
	const addAll = (blocksToAdd: readonly SideChatLessonBlock[]) => { for (const block of blocksToAdd) selected.add(block); };
	const positionOf = new Map(allBlocks.map((block, index) => [block, index] as const));
	const anchorPositions = anchorBlocks.map((block) => positionOf.get(block) ?? -1).filter((index) => index >= 0);
	const firstAnchor = Math.min(...anchorPositions);
	const lastAnchor = Math.max(...anchorPositions);

	if (intent === "wording") {
		addAll(anchorBlocks);
	} else if (intent === "formula") {
		addAll(segmentBlocks);
		const hasOtherPremise = segmentBlocks.some((block) => !anchorBlocks.includes(block) &&
			(block.kind === "teacher" || block.kind === "learner" || block.kind === "notes"));
		if (!hasOtherPremise) {
			const prior = nonHistory.filter((block) => (positionOf.get(block) ?? Infinity) < firstAnchor &&
				(block.kind === "teacher" || block.kind === "learner" || block.kind === "notes"));
			addAll(prior.slice(-2));
		}
	} else if (intent === "proof") {
		const segmentEnd = segmentBlocks.length > 0
			? Math.max(...segmentBlocks.map((block) => positionOf.get(block) ?? lastAnchor))
			: lastAnchor;
		addAll(nonHistory.filter((block) => (positionOf.get(block) ?? Infinity) <= segmentEnd));
	} else if (intent === "comparison") {
		addAll(segmentBlocks);
		const terms = comparisonTerms(`${lastUser?.text ?? ""}\n${(lastUser?.quotes ?? []).join("\n")}`);
		const matches = terms.length === 0 ? [] : nonHistory.filter((block) => {
			if (selected.has(block)) return false;
			if (block.kind === "history" || block.kind === "conclusion") return false;
			const text = block.text.toLowerCase();
			return terms.some((term) => text.includes(term));
		});
		addAll(matches);
		const hasOutside = nonHistory.some((block) => !segmentBlocks.includes(block) && !anchorBlocks.includes(block));
		if (matches.length === 0 && hasOutside) return expanded("expanded_insufficient_context");
	} else if (intent === "practice") {
		addAll(segmentBlocks);
		addAll(nonHistory.filter((block) => block.assessment === true || (block.kind === "notes" && block.index >= start)));
	}

	const selectedBlocks = allBlocks.filter((block) => selected.has(block));
	if (selectedBlocks.length === 0 || !selectedBlocks.some((block) => block.index === anchorIndex)) {
		return expanded("expanded_insufficient_context");
	}
	return {
		intent, mode: "selected", reason: "selected", start, allBlocks, selectedBlocks,
		text: renderBlocks(selectedBlocks),
	};
}

export function selectedSideChatLessonText(messages: readonly LhMessage[], thread: SideChatThread): string {
	return selectSideChatLesson(messages, thread).text;
}

/** Native/ACP handoff keeps every live assessment statement (never its key)
 * while limiting archive turns to the selected public boundaries. */
export function selectedSideChatLessonHandoff(messages: readonly LhMessage[], thread: SideChatThread): {
	start: number;
	assessment: string;
	archive: { index: number; text: string }[];
} {
	const selection = selectSideChatLesson(messages, thread, { conservativeCut: true });
	const assessment = citationsToReadableText(
		selection.allBlocks.filter((block) => block.assessment).map((block) => block.text).join("\n\n"),
	);
	const archive = selection.selectedBlocks.flatMap((block) =>
		!block.assessment && block.index >= selection.start
			? [{ index: block.index, text: citationsToReadableText(block.text) }]
			: [],
	);
	return { start: selection.start, assessment, archive };
}
