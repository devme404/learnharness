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

export interface QueueLaunchPayload {
	title: string;
	kind?: "practice";
	graphContext: {
		propositions: QueueProbeTarget[];
	};
	learningContext?: { courseId: string; chapterId?: string; goal?: string };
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
	item: Pick<QueueItem, "actionKind">,
): string | undefined {
	return item.actionKind === "l2_probe" ? CHAPTER_PROBE_OPENING_PROMPT : undefined;
}

/** The single payload builder shared by Home's start action and deep links. */
export function queueItemLaunchPayload(
	item: Pick<
		QueueItem,
		"title" | "actionKind" | "nodeId" | "courseId" | "chapterId"
	> & { probeTargets?: ReadonlyArray<QueueProbeTarget> },
): QueueLaunchPayload {
	const goal = item.actionKind === "l2_probe"
		? CHAPTER_PROBE_GOAL
		: item.actionKind === "micro_repair"
			? "针对上次出错的关键条件，用一道新情境题延迟复测。先让学习者独立判断，结论后结束，本轮不追加同型练习。"
			: undefined;
	const isPractice =
		item.actionKind === "l2_probe" ||
		item.actionKind === "practice_interleave" ||
		item.actionKind === "review_recall" ||
		item.actionKind === "micro_repair" ||
		item.actionKind === "closed_book_drill" ||
		item.actionKind === "warmup_review";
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
					},
				}
			: {}),
	};
}
