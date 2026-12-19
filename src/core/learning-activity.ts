/**
 * Minimal activity references for exact queue-item starts (A2).
 *
 * A ref carries only the learning day, course identity and queue item id.
 * It never carries paths, prompts, model instructions, chapter content or
 * arbitrary routes. The deep link layer transports the opaque token and the
 * app re-resolves it against the latest queue before creating anything.
 */

import type { QueueItem } from "./scheduler/daily-queue.ts";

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

/** Opening message for a queue activity when the server owns one, so Today
 * and deep links send the same explicit instructions. */
export function queueItemOpeningPrompt(
	item: Pick<QueueItem, "actionKind"> & { estimatedMinutes?: number },
): string | undefined {
	return item.actionKind === "l2_probe"
		? chapterProbeOpeningPrompt(item.estimatedMinutes)
		: undefined;
}

/** The single payload builder shared by Home's start action and deep links. */
export function queueItemLaunchPayload(
	item: Pick<
		QueueItem,
		"title" | "actionKind" | "nodeId" | "courseId" | "chapterId"
	> & {
		estimatedMinutes?: number;
		probeTargets?: ReadonlyArray<QueueProbeTarget>;
	},
): QueueLaunchPayload {
	const budgetMinutes = isValidBudgetMinutes(item.estimatedMinutes)
		? item.estimatedMinutes
		: undefined;
	const isPractice =
		item.actionKind === "l2_probe" ||
		item.actionKind === "practice_interleave" ||
		item.actionKind === "review_recall" ||
		item.actionKind === "micro_repair" ||
		item.actionKind === "closed_book_drill" ||
		item.actionKind === "warmup_review";
	const microRepairGoal =
		"针对上次出错的关键条件，用一道新情境题延迟复测。先让学习者独立判断，结论后结束，本轮不追加同型练习。";
	const goal =
		item.actionKind === "l2_probe"
			? chapterProbeGoal(budgetMinutes)
			: item.actionKind === "micro_repair"
				? budgetMinutes !== undefined
					? `${microRepairGoal}（限时 ${budgetMinutes} 分钟：一道聚焦新情境题，短决策短推理，不拆多问、不做长计算。）`
					: microRepairGoal
				: isPractice && budgetMinutes !== undefined
					? `限时 ${budgetMinutes} 分钟练习：${item.title}。一道聚焦短题，短决策短推理，不拆多问、不做长计算。`
					: undefined;
	const probeTargets = item.actionKind === "l2_probe"
		? normalizeQueueProbeTargets(item.probeTargets)
		: [];
	const propositions: QueueProbeTarget[] = probeTargets.length > 0
		? probeTargets
		: [{ id: item.nodeId, name: item.title, statement: item.title }];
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
						...(item.chapterId ? { chapterId: item.chapterId } : {}),
						...(budgetMinutes !== undefined ? { budgetMinutes } : {}),
					},
				}
			: {}),
	};
}
