/**
 * Minimal activity references for exact queue-item starts (A2).
 *
 * A ref carries only the learning day, course identity and queue item id.
 * It never carries paths, prompts, model instructions, chapter content or
 * arbitrary routes. The deep link layer transports the opaque token and the
 * app re-resolves it against the latest queue before creating anything.
 */

import type { QueueItem } from "./scheduler/daily-queue.ts";
import {
	activeProblemOccurrenceOf,
	PRACTICE_PROBLEM_TOOL,
	type LhMessage,
} from "./native-messages.ts";
import {
	studyBlockItemIds,
	type StudyBlockMember,
	type StudyBlockMetadata,
} from "./study-blocks.ts";

export const ACTIVITY_REF_PREFIX = "a1_";
const ACTIVITY_REF_RE = /^[A-Za-z0-9_-]{4,512}$/;
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export interface ActivityReference {
	date: string;
	courseId?: string;
	itemId: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
	let output = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const a = bytes[i]!;
		const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
		const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
		const triple = (a << 16) | (b << 8) | c;
		output += BASE64URL[(triple >> 18) & 63];
		output += BASE64URL[(triple >> 12) & 63];
		if (i + 1 < bytes.length) output += BASE64URL[(triple >> 6) & 63];
		if (i + 2 < bytes.length) output += BASE64URL[triple & 63];
	}
	return output;
}

function base64UrlToBytes(raw: string): Uint8Array | null {
	if (!/^[A-Za-z0-9_-]+$/.test(raw) || raw.length % 4 === 1) return null;
	const values: number[] = [];
	for (const char of raw) {
		const index = BASE64URL.indexOf(char);
		if (index === -1) return null;
		values.push(index);
	}
	const bytes: number[] = [];
	for (let i = 0; i < values.length; i += 4) {
		const a = values[i]!;
		const b = values[i + 1] ?? 0;
		const c = values[i + 2] ?? 0;
		const d = values[i + 3] ?? 0;
		const triple = (a << 18) | (b << 12) | (c << 6) | d;
		bytes.push((triple >> 16) & 255);
		if (i + 2 < values.length) bytes.push((triple >> 8) & 255);
		if (i + 3 < values.length) bytes.push(triple & 255);
	}
	return new Uint8Array(bytes);
}

export function encodeActivityReference(input: ActivityReference): string {
	const payload = JSON.stringify({
		v: 1,
		d: input.date,
		c: input.courseId ?? null,
		i: input.itemId,
	});
	return (
		ACTIVITY_REF_PREFIX +
		bytesToBase64Url(new TextEncoder().encode(payload))
	);
}

export function decodeActivityReference(raw: unknown): ActivityReference | null {
	if (typeof raw !== "string" || !ACTIVITY_REF_RE.test(raw)) return null;
	if (!raw.startsWith(ACTIVITY_REF_PREFIX)) return null;
	const encoded = raw.slice(ACTIVITY_REF_PREFIX.length);
	const bytes = base64UrlToBytes(encoded);
	if (!bytes) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		return null;
	const record = parsed as Record<string, unknown>;
	if (
		Object.keys(record).sort().join(",") !==
		"c,d,i,v"
	)
		return null;
	if (record.v !== 1) return null;
	if (typeof record.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(record.d))
		return null;
	if (record.c !== null && (typeof record.c !== "string" || !record.c.trim()))
		return null;
	if (
		typeof record.i !== "string" ||
		!record.i.trim() ||
		record.i.length > 300
	)
		return null;
	const result: ActivityReference = {
		date: record.d,
		...(typeof record.c === "string" ? { courseId: record.c } : {}),
		itemId: record.i,
	};
	// Accept only the canonical single encoding of this payload.
	return encodeActivityReference(result) === raw ? result : null;
}

export function queueItemActivityRef(
	dateIso: string,
	item: Pick<QueueItem, "courseId" | "itemId">,
): string {
	return encodeActivityReference({
		date: dateIso,
		...(item.courseId ? { courseId: item.courseId } : {}),
		itemId: item.itemId,
	});
}

export interface QueueProbeTarget {
	id: string;
	name: string;
	statement: string;
}

/** Explicit instructions for a chapter coverage probe: one integrated problem
 * over every listed target, no hints, and attribution only for targets the
 * problem actually exercises. */
export const CHAPTER_PROBE_GOAL =
	"用一道整合所列全部目标的综合无提示诊断题（ONE integrated, no-hint problem）快速诊断这些知识点；只把题目目标标为它实际考查的节点，未实际考查的目标不记分。独立答对就结束，答错只澄清具体缺口，不重复讲解或追加同型题。";

export const CHAPTER_PROBE_OPENING_PROMPT =
	"Start a chapter coverage probe. Pose ONE integrated, no-hint problem that exercises every proposition listed in context together. " +
	"Do not explain or hint before the problem. Tag the problem only to the propositions it actually exercises. " +
	"When you conclude, attribute evidence only to targets actually tested — never credit every listed target by fallback. " +
	"If the answer is wrong or incomplete, clarify only the specific gaps you observed and stop.";

export const MIN_PRACTICE_BUDGET_MINUTES = 1;
export const MAX_PRACTICE_BUDGET_MINUTES = 1440;

export function isValidBudgetMinutes(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= MIN_PRACTICE_BUDGET_MINUTES &&
		value <= MAX_PRACTICE_BUDGET_MINUTES
	);
}

export type PracticeBudgetTier = "short" | "retest" | "extended" | "comprehensive";

export interface PracticeBudgetLimits {
	budgetMinutes: number;
	tier: PracticeBudgetTier;
	maxStatementChars: number;
	maxSolutionChars: number;
	maxSubQuestions: number;
}

/** Deterministic size/shape limits derived from a session's minute budget.
 *  Short automatic probes/retests stay to one focused decision; longer timed
 *  comprehensive assessments scale the allowed reasoning and parts. */
export function practiceBudgetLimits(
	budgetMinutes: number | undefined,
): PracticeBudgetLimits | undefined {
	if (!isValidBudgetMinutes(budgetMinutes)) return undefined;
	if (budgetMinutes <= 6) {
		return {
			budgetMinutes,
			tier: "short",
			maxStatementChars: 600,
			maxSolutionChars: 1000,
			maxSubQuestions: 1,
		};
	}
	if (budgetMinutes <= 8) {
		return {
			budgetMinutes,
			tier: "retest",
			maxStatementChars: 850,
			maxSolutionChars: 1500,
			maxSubQuestions: 1,
		};
	}
	if (budgetMinutes <= 15) {
		return {
			budgetMinutes,
			tier: "extended",
			maxStatementChars: 1500,
			maxSolutionChars: 3000,
			maxSubQuestions: 2,
		};
	}
	return {
		budgetMinutes,
		tier: "comprehensive",
		maxStatementChars: 2800,
		maxSolutionChars: 6000,
		maxSubQuestions: 4,
	};
}

function countSubQuestions(statement: string): number {
	const letterParen =
		statement.match(/(?<![A-Za-z0-9_'’′^}\]])[（(][a-z][）)]/gi) ?? [];
	const numericParen =
		statement.match(/(?<![A-Za-z0-9_'’′^}\]])[（(]\d+[）)]/g) ?? [];
	const circled = statement.match(/[\u2460-\u249b]/g) ?? [];
	const ordinalParts =
		statement.match(/第\s*[一二三四五六七八九十百\d]+\s*(?:小?问|小?题|部分)/g) ?? [];
	const lineNumbered =
		statement.match(
			/(?:^|\n)\s*(?:\d+\s*[.)、）]|[a-z][.)、]|[一二三四五六七八九十]+\s*[、.)）])(?=\s*\S)/gi,
		) ?? [];
	const inlineChineseEnum =
		statement.match(/(?:^|[\s；;。，,])\s*[一二三四五六七八九十]+\s*[、.)）]/g) ?? [];
	const commandConjunctions =
		statement.match(
			/\b(?:prove|show|derive|compute|calculate|evaluate|find|determine|solve)\b[^.\n?]{0,120}?\b(?:and\s+then|then|and)\b\s*(?:prove|show|derive|compute|calculate|evaluate|find|determine|solve)\b/gi,
		) ?? [];
	let count = Math.max(
		1,
		letterParen.length,
		numericParen.length,
		circled.length,
		ordinalParts.length,
		lineNumbered.length,
		inlineChineseEnum.length,
		commandConjunctions.length > 0 ? commandConjunctions.length + 1 : 0,
	);
	const questionMarks = (statement.match(/[?？]/g) ?? []).length;
	if (questionMarks > 1) count = Math.max(count, questionMarks);
	return count;
}

const COMPOUND_PROBLEM_PATTERNS: ReadonlyArray<RegExp> = [
	/\b(?:for each of|each of the following|answer (?:all|both|each)|following (?:parts|questions|problems)|sub-?questions?)\b/i,
	/\bpart\s*\(?[a-z]\)?\b/i,
	/\b(?:prove|show)\b[^.\n?]{0,120}\band\b[^.\n?]{0,120}\b(?:prove|show)\b/i,
	/\bcompute\b[^.\n?]{0,120}\b(?:for each|for every|for all)\b/i,
	/分别\s*(?:求|计算|证明|判断|讨论|说明|写出|画出|化简|解出?|求出?)/,
	/(?:求|计算|证明|判断|讨论|化简|解出?|求出?)[^。\n？?]{0,80}[；;，,]\s*(?:并且?|同时|再|然后)?\s*(?:求|计算|证明|判断|讨论|化简|解出?|求出?)/,
	/(?:证明|求证)[^。\n？?]{0,120}(?:并且?|同时)[^。\n？?]{0,120}(?:证明|求证)/,
];

/** Deterministic hard guard for timed problems: rejects overlong statements,
 *  overlong committed solutions, and compound/multipart output that cannot fit
 *  the budget. Unbudgeted sessions return no problems (normal practice and
 *  existing plugins stay unchanged). Multi-target integrated probes remain
 *  valid — only length and sub-question shape are bounded. */
export function practiceProblemBudgetProblems(
	input: { statement?: unknown; modelSolution?: unknown },
	budgetMinutes: number | undefined,
): string[] {
	const limits = practiceBudgetLimits(budgetMinutes);
	if (!limits) return [];
	const problems: string[] = [];
	const statement = typeof input.statement === "string" ? input.statement.trim() : "";
	const solution =
		typeof input.modelSolution === "string" ? input.modelSolution.trim() : "";
	if (statement.length > limits.maxStatementChars) {
		problems.push(
			`Problem statement is too long for the ${limits.budgetMinutes}-minute budget (${statement.length} > ${limits.maxStatementChars} characters). ` +
				"Shorten it to one focused decision with short reasoning, then retry the problem call.",
		);
	}
	if (solution.length > limits.maxSolutionChars) {
		problems.push(
			`Model solution is too long for the ${limits.budgetMinutes}-minute budget (${solution.length} > ${limits.maxSolutionChars} characters). ` +
				"Shorten the committed reasoning, then retry the problem call.",
		);
	}
	if (statement) {
		const subQuestions = countSubQuestions(statement);
		const hasCompoundPattern = COMPOUND_PROBLEM_PATTERNS.some((pattern) =>
			pattern.test(statement),
		);
		// Compound wording implies at least two parts, so it only exceeds budgets
		// that allow a single sub-question; extended/comprehensive tiers may keep
		// their explicitly allowed linked parts up to limits.maxSubQuestions.
		const compound =
			subQuestions > limits.maxSubQuestions ||
			(hasCompoundPattern && limits.maxSubQuestions < 2);
		if (compound) {
			problems.push(
				`Problem is compound for the ${limits.budgetMinutes}-minute budget (${subQuestions} sub-question(s) detected; limit ${limits.maxSubQuestions}). ` +
					"Pose ONE focused, no-hint integrated decision with short reasoning — no multipart proof or long computation. " +
					"Tighten the statement and retry the problem call.",
			);
		}
	}
	return problems;
}

/** Per-turn prompt note carrying the actual number for budgeted practice. */
export function practiceBudgetPromptNote(
	budgetMinutes: number | undefined,
): string | undefined {
	const limits = practiceBudgetLimits(budgetMinutes);
	if (!limits) return undefined;
	const shortTier = limits.tier === "short" || limits.tier === "retest";
	const shape = shortTier
		? "Pose ONE focused, no-hint integrated problem built around a single short decision with short reasoning. No multipart sub-questions, no long proofs, and no long computations."
		: `Pose ONE integrated, no-hint timed assessment problem sized for ${limits.budgetMinutes} minutes (up to ${limits.maxSubQuestions} linked part(s), still one coherent demand). Stay within the time budget rather than padding with long computations.`;
	return [
		`[Timed Practice Budget — ${limits.budgetMinutes} minutes]`,
		`This session has a hard ${limits.budgetMinutes}-minute per-problem budget (learningContext.budgetMinutes=${limits.budgetMinutes}). The timer enforces it.`,
		shape,
		`The problem tool rejects a statement over ${limits.maxStatementChars} characters, a modelSolution over ${limits.maxSolutionChars} characters, or compound/multipart output beyond ${limits.maxSubQuestions} sub-question(s). If rejected, retry with a tighter problem.`,
		"Tag and attribute evidence only for propositions the problem actually exercises — multi-target probes may still earn partial attribution, and untested targets never receive fallback credit.",
	].join("\n");
}

const TIMED_SHORT_PROBE_GOAL_PREFIX = "限时聚焦短题诊断：";
const TIMED_SCOPED_PROBE_GOAL_PREFIX = "限时综合诊断：";

/** True for the legacy unbudgeted chapter-probe goal, historical timed variants
 *  that kept the legacy prefix, and the distinct timed short/scoped goals. */
export function isChapterProbeGoal(goal: unknown): boolean {
	return (
		typeof goal === "string" &&
		(goal.startsWith(CHAPTER_PROBE_GOAL) ||
			goal.startsWith(TIMED_SHORT_PROBE_GOAL_PREFIX) ||
			goal.startsWith(TIMED_SCOPED_PROBE_GOAL_PREFIX))
	);
}

export function chapterProbeGoal(budgetMinutes?: number): string {
	const limits = practiceBudgetLimits(budgetMinutes);
	if (!limits) return CHAPTER_PROBE_GOAL;
	if (limits.tier === "short" || limits.tier === "retest") {
		return (
			`${TIMED_SHORT_PROBE_GOAL_PREFIX}${limits.budgetMinutes} 分钟。` +
			"从所列目标池中选择实际可考查的目标子集（允许只覆盖其中一部分，不要求逐个覆盖），只出一道聚焦、无提示的整合短题（ONE focused, no-hint integrated problem），围绕一个聚焦判断（ONE focused judgement）与短推理（short reasoning）快速诊断。不拆多问（no multipart sub-questions），不做长证明或长计算（no long proofs or long computations）。只把题目目标标为它实际考查的节点，未实际考查的目标不记分；独立答对就结束，答错只澄清具体缺口，不重复讲解或追加同型题。"
		);
	}
	return (
		`${TIMED_SCOPED_PROBE_GOAL_PREFIX}${limits.budgetMinutes} 分钟综合评估。` +
		"从所列目标池中选择可实际考查的目标子集（允许只覆盖其中一部分，不要求逐个覆盖），用一道无提示的整合题在限时内综合考查。只给实际考查的目标记分，未考查目标不记分；独立答对就结束，答错只澄清具体缺口，不重复讲解或追加同型题。"
	);
}

export function chapterProbeOpeningPrompt(budgetMinutes?: number): string {
	const limits = practiceBudgetLimits(budgetMinutes);
	if (!limits) return CHAPTER_PROBE_OPENING_PROMPT;
	if (limits.tier === "short" || limits.tier === "retest") {
		return (
			`Start a timed short chapter probe. Time budget: ${limits.budgetMinutes} minutes. ` +
			"Draw from the listed target pool and pose ONE focused, no-hint integrated problem built around ONE focused judgement with short reasoning — a subset of the listed targets is allowed and covering the whole pool is not required. " +
			"No multipart sub-questions, no long proofs, no long computations. Do not explain or hint before the problem. " +
			"Tag the problem only to the propositions it actually exercises and attribute evidence only to targets actually tested — never credit untested targets by fallback. " +
			"If the answer is wrong or incomplete, clarify only the specific gaps you observed and stop."
		);
	}
	const partNote =
		limits.maxSubQuestions > 1
			? ` Use at most ${limits.maxSubQuestions} linked part(s) within one coherent demand.`
			: "";
	return (
		`Start a timed chapter probe. Time budget: ${limits.budgetMinutes} minutes for a comprehensive timed assessment. ` +
		"Draw from the listed target pool and pose ONE coherent, no-hint integrated problem that fits the budget — a subset of the listed targets is allowed and covering the whole pool is not required." +
		`${partNote} Do not explain or hint before the problem. ` +
		"Tag the problem only to the propositions it actually exercises and attribute evidence only to targets actually tested — never credit untested targets by fallback. " +
		"If the answer is wrong or incomplete, clarify only the specific gaps you observed and stop."
	);
}

export interface QueueLaunchPayload {
	title: string;
	kind?: "practice";
	graphContext: {
		propositions: QueueProbeTarget[];
	};
	learningContext?: {
		courseId: string;
		chapterId?: string;
		goal?: string;
		budgetMinutes?: number;
	};
}

/** Validated chapter-probe targets; malformed entries are dropped, never
 * replaced with title-as-statement placeholders. */
export function normalizeQueueProbeTargets(raw: unknown): QueueProbeTarget[] {
	if (!Array.isArray(raw)) return [];
	const targets: QueueProbeTarget[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const { id, name, statement } = entry as {
			id?: unknown;
			name?: unknown;
			statement?: unknown;
		};
		if (
			typeof id !== "string" ||
			typeof name !== "string" ||
			typeof statement !== "string" ||
			!id.trim() ||
			!name.trim() ||
			!statement.trim() ||
			seen.has(id)
		) {
			continue;
		}
		seen.add(id);
		targets.push({ id, name, statement });
	}
	return targets;
}

export type QueueLaunchItem = Pick<
	QueueItem,
	"title" | "actionKind" | "nodeId" | "courseId" | "chapterId"
> & {
	itemId?: string;
	estimatedMinutes?: number;
	reasons?: readonly string[];
	probeTargets?: ReadonlyArray<QueueProbeTarget>;
	studyBlock?: StudyBlockMetadata;
};

export type QueueOpeningItem = Partial<
	Pick<
		QueueItem,
		| "title"
		| "nodeId"
		| "courseId"
		| "chapterId"
		| "estimatedMinutes"
		| "reasons"
		| "probeTargets"
	>
> & {
	actionKind: QueueItem["actionKind"];
	itemId?: string;
	studyBlock?: StudyBlockMetadata;
};

export const TARGETED_TEACHING_GOAL_PREFIX = "针对性重讲缺口：";
export const STUDY_BLOCK_GOAL_PREFIX = "连续分组练习：";

function isTargetedTeachingItem(
	item: Partial<Pick<QueueItem, "actionKind">> & { reasons?: readonly string[] },
): boolean {
	return (
		item.actionKind === "new_encode" &&
		Array.isArray(item.reasons) &&
		item.reasons.includes("targeted_teaching")
	);
}

export function isTargetedTeachingGoal(goal: unknown): boolean {
	return (
		typeof goal === "string" && goal.startsWith(TARGETED_TEACHING_GOAL_PREFIX)
	);
}

export function isStudyBlockGoal(goal: unknown): boolean {
	return typeof goal === "string" && goal.startsWith(STUDY_BLOCK_GOAL_PREFIX);
}

export function targetedTeachingGoal(
	item: Partial<Pick<QueueItem, "title" | "estimatedMinutes">>,
): string {
	const title = item.title?.trim() || "薄弱缺口";
	const budget = isValidBudgetMinutes(item.estimatedMinutes)
		? `（限时 ${item.estimatedMinutes} 分钟）`
		: "";
	return (
		`${TARGETED_TEACHING_GOAL_PREFIX}${title}${budget}。` +
		"只针对已诊断出的薄弱缺口重新讲解（reteach the diagnosed gaps）：澄清误解、关键条件和推理步骤，不泛讲整章，不扩展到清单之外的缺口；每讲清一个缺口只做一次简短确认，不追加额外问题或新题，确认理解后即停止。"
	);
}

export function targetedTeachingOpeningPrompt(
	item: Partial<Pick<QueueItem, "title" | "estimatedMinutes">>,
): string {
	const title = item.title?.trim() || "the diagnosed gap";
	const budget = isValidBudgetMinutes(item.estimatedMinutes)
		? ` Time budget: ${item.estimatedMinutes} minutes.`
		: "";
	return (
		`Start a targeted reteaching session for ${title} now.` +
		budget +
		" Reteach only the diagnosed gap(s) in context: address the specific misunderstanding, key condition, and reasoning step that broke, one gap at a time." +
		" Do not re-teach the whole chapter or expand beyond the listed gap(s), and do not add extra questions or practice problems beyond a short confirmation that the gap is repaired."
	);
}

const FALLBACK_MEMBER_MINUTES: Readonly<
	Partial<Record<QueueItem["actionKind"], number>>
> = {
	l2_probe: 6,
	review_recall: 6,
	practice_interleave: 8,
	micro_repair: 7,
	warmup_review: 5,
	new_encode: 15,
	closed_book_drill: 10,
};

function fallbackMemberFromItemId(
	itemId: string,
	item: QueueLaunchItem,
): StudyBlockMember {
	const parts = itemId.split(":");
	let nodeId = item.nodeId;
	let courseId = item.courseId;
	let chapterId = item.chapterId;
	const parsedKind = parts[0] === "q" ? parts[1] : undefined;
	if (parsedKind === "l2_probe" && parts[2] === "chapter") {
		courseId = parts[3] || courseId;
		chapterId = parts.slice(4).join(":") || chapterId;
	} else if (parsedKind === "l2_probe" && parts[2] === "node") {
		courseId = parts[3] || courseId;
		nodeId = parts.slice(4).join(":") || nodeId;
	} else if (parts[0] === "q" && parts[1]) {
		nodeId = parts.slice(2).join(":") || nodeId;
	}
	const actionKind =
		parsedKind && parsedKind !== "warmup"
			? (parsedKind as QueueItem["actionKind"])
			: item.actionKind;
	// A grouped item's own estimatedMinutes is the session total; never reuse
	// it as each member's budget. Infer the atomic kind's default budget so a
	// mixed-budget block (e.g. recall 6 + interleave 8) keeps both member
	// limits when metadata crossed a serialization seam.
	const defaultMinutes = FALLBACK_MEMBER_MINUTES[actionKind];
	return {
		itemId,
		nodeId,
		title: item.title,
		...(courseId ? { courseId } : {}),
		...(chapterId ? { chapterId } : {}),
		actionKind,
		estimatedMinutes:
			defaultMinutes ??
			(isValidBudgetMinutes(item.estimatedMinutes)
				? item.estimatedMinutes
				: 6),
	};
}

/** Accepted native practice problem poses in record order (clean acks only;
 *  errored/dangling poses never consume a group member). Dismissed/skipped
 *  poses keep their clean ack and therefore count as consumed. */
function acceptedNativePracticeProblemPoses(
	messages: readonly LhMessage[],
): string[] {
	const cleanResultIds = new Set<string>();
	for (const message of messages) {
		if ((message as { role?: string }).role !== "toolResult") continue;
		const result = message as { isError?: unknown; toolCallId?: unknown };
		if (result.isError !== true && typeof result.toolCallId === "string") {
			cleanResultIds.add(result.toolCallId);
		}
	}
	const ids: string[] = [];
	for (const message of messages) {
		if ((message as { role?: string }).role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const call = block as { type?: unknown; name?: unknown; id?: unknown };
			if (
				call.type === "toolCall" &&
				call.name === PRACTICE_PROBLEM_TOOL &&
				typeof call.id === "string" &&
				cleanResultIds.has(call.id)
			) {
				ids.push(call.id);
			}
		}
	}
	return ids;
}

function itemIdMemberMinutes(itemId: string): number | undefined {
	const parts = itemId.split(":");
	if (parts[0] !== "q" || !parts[1] || parts[1] === "warmup") return undefined;
	return FALLBACK_MEMBER_MINUTES[parts[1] as QueueItem["actionKind"]];
}

/**
 * Exact minute budget for the current member of a native queued study-block
 * group, decoded from the opaque activityRef (never parsed out of prompt/goal
 * text). UI passes target "active" (the active accepted pose's member index);
 * the server passes target "next" (count of accepted poses, so an active or
 * skipped pose counts as consumed before the next problem). Any unknown ref,
 * non-grouped item, out-of-range index or unknown member kind keeps the
 * existing persisted group fallback (the group's max budget).
 */
export function practiceMemberBudgetMinutes(input: {
	activityRef?: unknown;
	messages: readonly LhMessage[];
	target: "active" | "next";
	fallbackMinutes?: number;
}): number | undefined {
	const fallback = input.fallbackMinutes;
	const decoded = decodeActivityReference(input.activityRef);
	if (!decoded) return fallback;
	const memberIds = studyBlockItemIds(decoded.itemId);
	if (memberIds.length < 2) return fallback;
	const poses = acceptedNativePracticeProblemPoses(input.messages);
	let index: number;
	if (input.target === "next") {
		index = poses.length;
	} else {
		const active = activeProblemOccurrenceOf(input.messages);
		if (!active || active.toolName !== PRACTICE_PROBLEM_TOOL) return fallback;
		index = poses.indexOf(active.toolCallId);
		if (index < 0) return fallback;
	}
	const memberId = memberIds[index];
	if (!memberId) return fallback;
	return itemIdMemberMinutes(memberId) ?? fallback;
}

/** Study-block members from the attached metadata, or decoded atomic item ids
 * as a conservative fallback when a grouped item crossed a serialization seam. */
function studyBlockMembersFor(
	item: Partial<QueueLaunchItem>,
): StudyBlockMember[] | undefined {
	const metadata = item.studyBlock;
	if (
		metadata &&
		Array.isArray(metadata.members) &&
		metadata.members.length >= 2
	) {
		return metadata.members;
	}
	if (typeof item.itemId !== "string") return undefined;
	const ids = studyBlockItemIds(item.itemId);
	if (ids.length < 2) return undefined;
	if (
		!item.title ||
		!item.nodeId ||
		!item.actionKind
	) {
		return ids.map((id) => ({
			itemId: id,
			nodeId: id,
			title: id,
			actionKind: "practice_interleave",
			estimatedMinutes: 6,
		}));
	}
	return ids.map((id) => fallbackMemberFromItemId(id, item as QueueLaunchItem));
}

function memberTargets(member: StudyBlockMember): QueueProbeTarget[] {
	const provided = normalizeQueueProbeTargets(member.probeTargets);
	if (provided.length > 0) return provided;
	return [{ id: member.nodeId, name: member.title, statement: member.title }];
}

function unionMemberTargets(
	members: ReadonlyArray<StudyBlockMember>,
): QueueProbeTarget[] {
	const seen = new Set<string>();
	const targets: QueueProbeTarget[] = [];
	for (const member of members) {
		for (const target of memberTargets(member)) {
			if (seen.has(target.id)) continue;
			seen.add(target.id);
			targets.push(target);
		}
	}
	return targets;
}

function sharedChapterId(
	members: ReadonlyArray<StudyBlockMember>,
): string | undefined {
	if (members.length === 0) return undefined;
	const chapter = members[0]!.chapterId?.trim();
	if (!chapter) return undefined;
	return members.every((member) => (member.chapterId?.trim() ?? "") === chapter)
		? chapter
		: undefined;
}

function groupPerProblemBudget(
	members: ReadonlyArray<StudyBlockMember>,
): number | undefined {
	const valid = members
		.map((member) => member.estimatedMinutes)
		.filter((minutes) => isValidBudgetMinutes(minutes));
	if (valid.length === 0) return undefined;
	// Homogeneous groups share one per-question budget; mixed-review blocks
	// (e.g. recall 6 + interleave 8) and synthetic blocks with differing member
	// minutes use the largest member's limit as the conservative per-problem
	// timer/guard bound (never the 14-minute session total), while each
	// member's own tighter limit is stated explicitly in the prompt.
	return Math.max(...valid);
}

function truncateText(value: string, limit: number): string {
	const clean = value.trim();
	if (limit <= 0) return "";
	if (clean.length <= limit) return clean;
	return `${clean.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

export function studyBlockGoal(
	members: ReadonlyArray<StudyBlockMember>,
): string {
	const count = members.length;
	const targetLists = members.map(memberTargets);
	const header =
		`${STUDY_BLOCK_GOAL_PREFIX}共 ${count} 题，按成员顺序逐题 one by one 进行，绝不合并成一道综合题（never all-in-one）：`;
	const footer =
		` 每一题只使用当前成员自己的目标并遵守该题自己的分钟限制（own per-question minute limit）；` +
		`完成一题并 conclude 后，在继续信号到来时直接进入下一题，直到 ${count} 题全部完成，不能在第 1 题后停止。` +
		`只完成清单中的 ${count} 题，不追加清单之外的额外问题、复测或热身（no extra questions）。` +
		"conclude 的 nodeAttributions 只显式记录当前题实际考查且属于当前成员的目标，绝不把其他成员或其他题的目标作为兜底归因（no fallback credit to other group targets）。";
	const fixedLength = header.length + footer.length + 2;
	const available = Math.max(120, 1000 - fixedLength);
	const descriptors = members.map((member, index) => {
		const title = member.title.trim() || `成员 ${index + 1}`;
		const ids = targetLists[index]!.map((target) => target.id).join(",");
		const probeNote =
			member.actionKind === "l2_probe"
				? "；该成员按自己的章节目标池出一道聚焦无提示题（可用子集）"
				: "";
		return `${index + 1}. 《${title}》 — 本题限时 ${member.estimatedMinutes} 分钟（own limit ${member.estimatedMinutes}m）；目标：${ids || member.nodeId}${probeNote}`;
	});
	let joined = descriptors.join("；");
	if (joined.length > available) {
		const separator = "；";
		const perMember = Math.max(
			24,
			Math.floor(
				(available - separator.length * Math.max(0, count - 1)) /
					Math.max(1, count),
			),
		);
		// Truncate inside each member's line so every listed member (and its
		// own minute limit) survives the 1000-char goal envelope; never trim
		// the joined list as a whole, which would silently drop later members.
		joined = members
			.map((member, index) => {
				const prefix = `${index + 1}. 《`;
				const suffix = `》 ${member.estimatedMinutes}m 目标：`;
				const room = Math.max(8, perMember - prefix.length - suffix.length);
				const titleLimit = Math.max(6, Math.floor(room * 0.45));
				const title = truncateText(
					member.title.trim() || `成员 ${index + 1}`,
					titleLimit,
				);
				const ids = truncateText(
					targetLists[index]!.map((target) => target.id).join(",") ||
						member.nodeId,
					Math.max(4, room - title.length),
				);
				return `${prefix}${title}${suffix}${ids}`;
			})
			.join(separator);
	}
	return `${header} ${joined}.${footer}`.slice(0, 1000).trim();
}

export function studyBlockOpeningPrompt(
	members: ReadonlyArray<StudyBlockMember>,
): string {
	const count = members.length;
	const targetLists = members.map(memberTargets);
	const memberLines = members.map((member, index) => {
		const ids = targetLists[index]!.map((target) => target.id).join(", ");
		const kindNote =
			member.actionKind === "l2_probe"
				? "single focused no-hint probe from this member's own target pool (a subset is allowed for its short budget; do not merge chapters/members)"
				: member.actionKind === "review_recall"
					? "single focused recall review for this member's target"
					: "single focused interleaved practice problem for this member's target";
		return `${index + 1}. "${member.title}" — own per-question limit: ${member.estimatedMinutes} minutes; target id(s): ${ids || member.nodeId}; ${kindNote}.`;
	});
	return [
		`Start this grouped study block now: ${count} members from the same course, one by one in this exact order — never combine them into one all-in-one integrated problem and never mix their targets into one problem.`,
		...memberLines,
		`Pose ONLY member 1's problem now: use only member 1's listed target(s), enforce member 1's own ${members[0]!.estimatedMinutes}-minute per-question limit, call the problem tool, and end the turn. Do not pose any other member's problem in this turn and do not ask extra clarifying questions first.`,
		`Each member gets exactly one problem with its own per-question minute constraint; never all-in-one.`,
		`After a member is concluded, wait for the learner's move-on signal, then continue directly to the next member in this list until all ${count} members are done. Concluding does not end the block after the first member while listed members remain — never stop after the first member while listed members remain.`,
		`Do not add any extra problems (no extra problems), retests, warm-ups, or questions beyond these ${count} listed members — no extra undesired questions.`,
		`Target only the current member's propositions, tag the problem only to the targets it actually exercises, and attribute evidence explicitly only to those tested targets — never fall back credit to any other group target.`,
	].join("\n");
}

/** Opening message for a queue activity when the server owns one, so Today
 * and deep links send the same explicit instructions. */
export function queueItemOpeningPrompt(
	item: QueueOpeningItem,
): string | undefined {
	const members = studyBlockMembersFor(item);
	if (members && members.length >= 2) {
		return studyBlockOpeningPrompt(members);
	}
	if (isTargetedTeachingItem(item)) {
		return targetedTeachingOpeningPrompt(item);
	}
	return item.actionKind === "l2_probe"
		? chapterProbeOpeningPrompt(item.estimatedMinutes)
		: undefined;
}

/** The single payload builder shared by Home's start action and deep links. */
export function queueItemLaunchPayload(item: QueueLaunchItem): QueueLaunchPayload {
	const budgetMinutes = isValidBudgetMinutes(item.estimatedMinutes)
		? item.estimatedMinutes
		: undefined;
	const groupMembers = studyBlockMembersFor(item);
	const isGroup = Boolean(groupMembers && groupMembers.length >= 2);
	const isTargetedTeaching = isTargetedTeachingItem(item);
	const isPractice =
		isGroup ||
		item.actionKind === "l2_probe" ||
		item.actionKind === "practice_interleave" ||
		item.actionKind === "review_recall" ||
		item.actionKind === "micro_repair" ||
		item.actionKind === "closed_book_drill" ||
		item.actionKind === "warmup_review";
	const microRepairGoal =
		"针对上次出错的关键条件，用一道新情境题延迟复测。先让学习者独立判断，结论后结束，本轮不追加同型练习。";
	const goal = isGroup
		? studyBlockGoal(groupMembers!)
		: item.actionKind === "l2_probe"
			? chapterProbeGoal(budgetMinutes)
			: isTargetedTeaching
				? targetedTeachingGoal(item)
				: item.actionKind === "micro_repair"
					? budgetMinutes !== undefined
						? `${microRepairGoal}（限时 ${budgetMinutes} 分钟：一道聚焦新情境题，短决策短推理，不拆多问、不做长计算。）`
						: microRepairGoal
					: isPractice && budgetMinutes !== undefined
						? `限时 ${budgetMinutes} 分钟练习：${item.title}。一道聚焦短题，短决策短推理，不拆多问、不做长计算。`
						: undefined;
	const groupBudgetMinutes = isGroup
		? groupPerProblemBudget(groupMembers!)
		: undefined;
	const effectiveBudgetMinutes = isGroup
		? groupBudgetMinutes
		: budgetMinutes;
	const probeTargets = isGroup
		? unionMemberTargets(groupMembers!)
		: item.actionKind === "l2_probe" ||
			  (isTargetedTeaching && item.probeTargets?.length)
			? normalizeQueueProbeTargets(item.probeTargets)
			: [];
	const propositions: QueueProbeTarget[] =
		probeTargets.length > 0
			? probeTargets
			: [{ id: item.nodeId, name: item.title, statement: item.title }];
	const chapterId = isGroup
		? sharedChapterId(groupMembers!)
		: item.chapterId;
	return {
		title: `${item.title} (${item.actionKind.replace(/_/g, " ")})`,
		...(isPractice ? { kind: "practice" as const } : {}),
		graphContext: {
			propositions,
		},
		...(item.courseId
			? {
					learningContext: {
						courseId: item.courseId,
						...(goal ? { goal } : {}),
						...(chapterId ? { chapterId } : {}),
						...(effectiveBudgetMinutes !== undefined
							? { budgetMinutes: effectiveBudgetMinutes }
							: {}),
					},
				}
			: {}),
	};
}
