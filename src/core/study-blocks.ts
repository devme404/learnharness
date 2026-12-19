/**
 * Study blocks group 2-4 consecutive same-course queue items of a compatible
 * kind into one continuous session.
 *
 * The queue item keeps its raw QueueItem shape, with the member item ids
 * encoded into a stable, bounded block id and the member metadata attached by
 * intersection. The id decodes back to the exact atomic ids so activity
 * tracking can expand completed/active blocks to their underlying queue items.
 *
 * Probes group only with probes. Recall and interleaved practice reviews group
 * together as one mixed-review family (preserving each member's own kind and
 * minute budget). Warmups, new teaching (including targeted teaching) and
 * micro repairs stay individual, and kinds never mix across families.
 */

import type { QueueItem } from "./scheduler/daily-queue.ts";

export const STUDY_BLOCK_ID_PREFIX = "sb1_";
export const STUDY_BLOCK_MIN_MEMBERS = 2;
export const STUDY_BLOCK_MAX_MEMBERS = 4;
export const STUDY_BLOCK_MAX_MINUTES = 24;
const MAX_BLOCK_ID_LENGTH = 300;
const MAX_ATOMIC_ITEM_ID_LENGTH = 300;

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export type StudyBlockMember = {
	itemId: string;
	nodeId: string;
	title: string;
	courseId?: string;
	chapterId?: string;
	actionKind: QueueItem["actionKind"];
	estimatedMinutes: number;
	probeTargets?: QueueItem["probeTargets"];
	reasons?: string[];
};

export interface StudyBlockMetadata {
	itemIds: string[];
	minutes: number;
	members: StudyBlockMember[];
}

/** Grouped queue items keep every QueueItem field and add optional block
 * metadata through an intersection (the raw QueueItem contract is untouched). */
export type StudyBlockQueueItem = QueueItem & {
	studyBlock?: StudyBlockMetadata;
};

type StudyBlockFamily = "probe" | "review";

function studyBlockFamily(
	actionKind: QueueItem["actionKind"],
): StudyBlockFamily | null {
	if (actionKind === "l2_probe") return "probe";
	if (
		actionKind === "review_recall" ||
		actionKind === "practice_interleave"
	) {
		return "review";
	}
	return null;
}

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder();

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
	if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw) || raw.length % 4 === 1) return null;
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
	return Uint8Array.from(bytes);
}

function writeVarint(out: number[], value: number): void {
	let current = value >>> 0;
	while (current >= 0x80) {
		out.push((current & 0x7f) | 0x80);
		current >>>= 7;
	}
	out.push(current);
}

function readVarint(
	bytes: Uint8Array,
	offset: number,
): { value: number; next: number } | null {
	let result = 0;
	let shift = 0;
	let position = offset;
	while (position < bytes.length && shift <= 28) {
		const byte = bytes[position++]!;
		result |= (byte & 0x7f) << shift;
		if ((byte & 0x80) === 0) return { value: result, next: position };
		shift += 7;
	}
	return null;
}

function commonPrefixLength(a: Uint8Array, b: Uint8Array): number {
	const limit = Math.min(a.length, b.length);
	let index = 0;
	while (index < limit && a[index] === b[index]) index++;
	return index;
}

function encodeBlockPayload(ids: readonly string[]): Uint8Array {
	const bytes: number[] = [];
	let previous: Uint8Array | null = null;
	for (const id of ids) {
		const current = utf8.encode(id);
		const prefix = previous ? commonPrefixLength(previous, current) : 0;
		const suffix = current.subarray(prefix);
		writeVarint(bytes, prefix);
		writeVarint(bytes, suffix.length);
		for (const byte of suffix) bytes.push(byte);
		previous = current;
	}
	return Uint8Array.from(bytes);
}

function maxBlockIdLength(courseId: string | undefined): number {
	// Keep the block id within decodeActivityReference's 300-char item id
	// limit AND leave enough of the 512-char activity reference budget for the
	// date/course JSON envelope.
	const courseLength = typeof courseId === "string" ? courseId.trim().length : 0;
	return Math.max(64, Math.min(MAX_BLOCK_ID_LENGTH, 320 - courseLength));
}

function encodeBlockIdWithLimit(
	ids: readonly string[],
	maxLength: number,
): string | null {
	if (ids.length < STUDY_BLOCK_MIN_MEMBERS || ids.length > STUDY_BLOCK_MAX_MEMBERS) {
		return null;
	}
	for (const id of ids) {
		if (
			typeof id !== "string" ||
			id.length === 0 ||
			id.length > MAX_ATOMIC_ITEM_ID_LENGTH
		) {
			return null;
		}
	}
	const id = STUDY_BLOCK_ID_PREFIX + bytesToBase64Url(encodeBlockPayload(ids));
	return id.length <= maxLength ? id : null;
}

function decodeBlockIds(itemId: string): string[] | null {
	if (!itemId.startsWith(STUDY_BLOCK_ID_PREFIX)) return null;
	const bytes = base64UrlToBytes(itemId.slice(STUDY_BLOCK_ID_PREFIX.length));
	if (!bytes || bytes.length === 0) return null;
	const ids: string[] = [];
	let previous: Uint8Array | null = null;
	let offset = 0;
	while (offset < bytes.length) {
		const prefixPart = readVarint(bytes, offset);
		if (!prefixPart) return null;
		const suffixPart = readVarint(bytes, prefixPart.next);
		if (!suffixPart) return null;
		offset = suffixPart.next;
		const prefixLength = prefixPart.value;
		const suffixLength = suffixPart.value;
		if (previous === null) {
			if (prefixLength !== 0) return null;
		} else if (prefixLength > previous.length) {
			return null;
		}
		if (suffixLength > bytes.length - offset) return null;
		const suffix = bytes.subarray(offset, offset + suffixLength);
		offset += suffixLength;
		const current = new Uint8Array(prefixLength + suffixLength);
		if (previous && prefixLength > 0) {
			current.set(previous.subarray(0, prefixLength), 0);
		}
		current.set(suffix, prefixLength);
		const text = utf8Decoder.decode(current);
		if (!text || text.length > MAX_ATOMIC_ITEM_ID_LENGTH) return null;
		ids.push(text);
		previous = current;
		if (ids.length > STUDY_BLOCK_MAX_MEMBERS) return null;
	}
	if (ids.length < STUDY_BLOCK_MIN_MEMBERS) return null;
	// Accept only the canonical encoding of this exact member list.
	const canonical = encodeBlockIdWithLimit(ids, MAX_BLOCK_ID_LENGTH);
	return canonical === itemId ? ids : null;
}

/** Atomic queue item ids for a raw id or a study-block id. A raw id returns
 * itself; malformed block-looking ids are treated as raw ids (never expanded). */
export function studyBlockItemIds(itemId: string): string[] {
	if (typeof itemId !== "string") return [];
	const decoded = decodeBlockIds(itemId);
	return decoded ?? [itemId];
}

/** True when the id is a canonical encoded study block id. */
export function isStudyBlockItemId(itemId: string): boolean {
	return decodeBlockIds(itemId) !== null;
}

export function studyBlockOf(
	item: Pick<QueueItem, "itemId"> & { studyBlock?: StudyBlockMetadata },
): StudyBlockMetadata | undefined {
	if (
		item.studyBlock &&
		Array.isArray(item.studyBlock.itemIds) &&
		item.studyBlock.itemIds.length >= STUDY_BLOCK_MIN_MEMBERS &&
		Array.isArray(item.studyBlock.members) &&
		item.studyBlock.members.length >= STUDY_BLOCK_MIN_MEMBERS
	) {
		return item.studyBlock;
	}
	return undefined;
}

function isGroupable(item: QueueItem): boolean {
	if (!item || studyBlockFamily(item.actionKind) === null) return false;
	if (typeof item.courseId !== "string" || !item.courseId.trim()) return false;
	if (typeof item.itemId !== "string" || !item.itemId) return false;
	// Never re-wrap an already grouped item.
	if (decodeBlockIds(item.itemId) !== null) return false;
	return true;
}

function slotsAreAdjacent(previous: QueueItem, next: QueueItem): boolean {
	const hasPrevious = previous.slot !== undefined;
	const hasNext = next.slot !== undefined;
	if (!hasPrevious && !hasNext) return true;
	if (!hasPrevious || !hasNext) return false;
	return previous.slot!.end === next.slot!.start;
}

function canJoin(previous: QueueItem, next: QueueItem): boolean {
	if (!isGroupable(previous) || !isGroupable(next)) return false;
	const previousFamily = studyBlockFamily(previous.actionKind);
	const nextFamily = studyBlockFamily(next.actionKind);
	return (
		previousFamily !== null &&
		previousFamily === nextFamily &&
		previous.courseId === next.courseId &&
		slotsAreAdjacent(previous, next)
	);
}

function partitionRun(run: readonly QueueItem[]): QueueItem[][] {
	const chunks: QueueItem[][] = [];
	let position = 0;
	while (position < run.length) {
		let end = position;
		let minutes = 0;
		while (
			end < run.length &&
			end - position < STUDY_BLOCK_MAX_MEMBERS
		) {
			const nextMinutes = run[end]!.estimatedMinutes;
			if (
				end > position &&
				minutes + nextMinutes > STUDY_BLOCK_MAX_MINUTES
			) {
				break;
			}
			minutes += nextMinutes;
			end += 1;
		}
		if (end === position) end = position + 1;
		// Avoid leaving a lone trailing member when shifting one member back
		// still keeps both chunks within the 24-minute cap.
		if (
			run.length - end === 1 &&
			end - position >= 3
		) {
			const shifted = run[end - 1]!;
			const trailing = run[end]!;
			if (shifted.estimatedMinutes + trailing.estimatedMinutes <= STUDY_BLOCK_MAX_MINUTES) {
				end -= 1;
			}
		}
		chunks.push(run.slice(position, end));
		position = end;
	}
	return chunks;
}

function memberMetadata(item: QueueItem): StudyBlockMember {
	return {
		itemId: item.itemId,
		nodeId: item.nodeId,
		title: item.title,
		...(item.courseId ? { courseId: item.courseId } : {}),
		...(item.chapterId ? { chapterId: item.chapterId } : {}),
		actionKind: item.actionKind,
		estimatedMinutes: item.estimatedMinutes,
		...(item.probeTargets?.length
			? { probeTargets: item.probeTargets.map((target) => ({ ...target })) }
			: {}),
		...(item.reasons?.length ? { reasons: [...item.reasons] } : {}),
	};
}

function roundScore(value: number): number {
	return Number.isFinite(value) ? +value.toFixed(6) : 0;
}

function buildGroupedItem(chunk: readonly QueueItem[]): StudyBlockQueueItem | null {
	if (
		chunk.length < STUDY_BLOCK_MIN_MEMBERS ||
		chunk.length > STUDY_BLOCK_MAX_MEMBERS
	) {
		return null;
	}
	const first = chunk[0]!;
	const last = chunk[chunk.length - 1]!;
	const itemIds = chunk.map((item) => item.itemId);
	const totalMinutes = chunk.reduce((sum, item) => sum + item.estimatedMinutes, 0);
	if (totalMinutes > STUDY_BLOCK_MAX_MINUTES) return null;
	const blockId = encodeBlockIdWithLimit(itemIds, maxBlockIdLength(first.courseId));
	if (!blockId) return null;

	const sharedChapter =
		chunk.every((item) => (item.chapterId ?? "") === (first.chapterId ?? "")) &&
		first.chapterId
			? first.chapterId
			: undefined;
	const uniqueTitles = [...new Set(chunk.map((item) => item.title))];
	const title =
		uniqueTitles.length === 1 ? uniqueTitles[0]! : uniqueTitles.join(" · ");
	const milestoneIds = [...new Set(chunk.flatMap((item) => item.milestoneIds ?? []))];
	const reasons = [...new Set(chunk.flatMap((item) => item.reasons ?? []))];
	const totalGain = chunk.reduce(
		(sum, item) => sum + item.expectedReadinessGain,
		0,
	);

	let probeTargets: QueueItem["probeTargets"];
	if (first.actionKind === "l2_probe") {
		const seen = new Set<string>();
		probeTargets = [];
		for (const item of chunk) {
			const targets = item.probeTargets?.length
				? item.probeTargets
				: [{ id: item.nodeId, name: item.title, statement: item.title }];
			for (const target of targets) {
				if (seen.has(target.id)) continue;
				seen.add(target.id);
				probeTargets.push({ ...target });
			}
		}
	}

	const {
		activityRef: _activityRef,
		chapterId: _chapterId,
		slot: _slot,
		probeTargets: _probeTargets,
		deferredByEnergy: _deferredByEnergy,
		...base
	} = first;
	const allHaveSlots = chunk.every((item) => item.slot !== undefined);
	const grouped: StudyBlockQueueItem = {
		...base,
		itemId: blockId,
		nodeId: first.nodeId,
		title,
		...(sharedChapter ? { chapterId: sharedChapter } : {}),
		estimatedMinutes: totalMinutes,
		expectedReadinessGain: roundScore(totalGain),
		priorityScore: roundScore(totalGain / Math.max(1, totalMinutes)),
		milestoneIds,
		reasons,
		...(allHaveSlots
			? { slot: { start: first.slot!.start, end: last.slot!.end } }
			: {}),
		...(probeTargets ? { probeTargets } : {}),
		...(chunk.every((item) => item.deferredByEnergy === true)
			? { deferredByEnergy: true }
			: {}),
		studyBlock: {
			itemIds,
			minutes: totalMinutes,
			members: chunk.map(memberMetadata),
		},
	};
	return grouped;
}

function emitChunk(
	chunk: readonly QueueItem[],
	output: StudyBlockQueueItem[],
): void {
	if (chunk.length === 1) {
		output.push(chunk[0]!);
		return;
	}
	const grouped = buildGroupedItem(chunk);
	if (grouped) {
		output.push(grouped);
		return;
	}
	// An encoded id can exceed the bounded activity-reference envelope for
	// pathologically long member ids. Split rather than emit an invalid id.
	if (chunk.length > 2) {
		const middle = Math.ceil(chunk.length / 2);
		emitChunk(chunk.slice(0, middle), output);
		emitChunk(chunk.slice(middle), output);
		return;
	}
	for (const item of chunk) output.push(item);
}

/** Group consecutive eligible same-course queue items (2-4 members, <=24m,
 * slot-adjacent when slots are present) into one queue item with an encoded
 * block id. Never mutates the input queue. */
export function groupStudyBlocks(
	items: readonly QueueItem[],
): StudyBlockQueueItem[] {
	const output: StudyBlockQueueItem[] = [];
	let index = 0;
	while (index < items.length) {
		const first = items[index]!;
		if (!isGroupable(first)) {
			output.push(first);
			index += 1;
			continue;
		}
		let runEnd = index + 1;
		while (runEnd < items.length) {
			const previous = items[runEnd - 1]!;
			const next = items[runEnd]!;
			if (!canJoin(previous, next)) break;
			runEnd += 1;
		}
		const run = items.slice(index, runEnd);
		for (const chunk of partitionRun(run)) emitChunk(chunk, output);
		index = runEnd;
	}
	return output;
}
