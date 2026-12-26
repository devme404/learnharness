/**
 * External coverage bookkeeping shared by queue confirmation and chapter
 * materialization.
 *
 * One confirmation moment produces one `external_sync` event per resolved node.
 * The event id carries the chapter and the chapter's original coverage
 * timestamp, so a retry finds the same identities and only fills gaps: a later
 * materialization that adds nodes appends the missing events without touching
 * the ones already recorded, and repeated confirmations are no-ops.
 */

import { createHash } from "node:crypto";
import type { NaturalChapter } from "../contracts/curriculum.ts";
import type { EpistemicEvent } from "../contracts/epistemic.ts";
import type { TombstoneEntry } from "../contracts/hypergraph.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";
import {
	getEpistemicEventsMeta,
	setEpistemicEventsMeta,
} from "../epistemic/replay-cache.ts";

export interface ExternalCoverageEventInput {
	chapter: Pick<NaturalChapter, "chapterId" | "courseId" | "nodeIds">;
	/** The chapter's persisted first-coverage moment (UTC ISO). */
	coveredAtIso: string;
	/** Ids of events already persisted for this ledger. */
	existingEventIds: ReadonlySet<string>;
	tombstones: ReadonlyArray<TombstoneEntry>;
	/** Optional exception note kept as a misconception tag. */
	note?: string;
}

export function externalCoverageEventId(
	chapterId: string,
	nodeId: string,
	coveredAtIso: string,
): string {
	return `external_sync:${chapterId}:${nodeId}:${coveredAtIso}`;
}

/**
 * Builds the missing `external_sync` events for a chapter's resolved nodes.
 * `slipped` preserves `grounding = "externally_covered"` without promoting a
 * node to `derived_once` or writing over stronger evidence.
 */
export function buildExternalCoverageEvents(
	input: ExternalCoverageEventInput,
): EpistemicEvent[] {
	const trimmedNote = input.note?.trim() || undefined;
	const resolvedNodeIds = [
		...new Set(
			input.chapter.nodeIds.map((nodeId) => resolveTombstoneChain(nodeId, input.tombstones)),
		),
	];
	const events: EpistemicEvent[] = [];
	for (const nodeId of resolvedNodeIds) {
		const eventId = externalCoverageEventId(
			input.chapter.chapterId,
			nodeId,
			input.coveredAtIso,
		);
		if (input.existingEventIds.has(eventId)) continue;
		events.push({
			eventId,
			timestamp: input.coveredAtIso,
			courseId: input.chapter.courseId,
			sourceKind: "external_sync",
			nodeId,
			status: "slipped",
			tierEvaluated: 0,
			directAttempt: false,
			hintRung: 0,
			...(trimmedNote ? { misconceptionTag: `external_exception:${trimmedNote}` } : {}),
		});
	}
	return events;
}

function hasLectureTimestamp(value: string | undefined): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

export type LectureCoverageChoiceMode = "follow" | "confirm" | "skip";

/** Lecture followed without claiming coverage or external mastery. */
export function isChapterLectureFollowed(
	chapter: Pick<NaturalChapter, "lectureFollowAt">,
): boolean {
	return hasLectureTimestamp(chapter.lectureFollowAt);
}

/**
 * True only while an explicit lecture-coverage confirmation is the active
 * choice. A follow choice or an explicit revert suppresses a stale stored
 * timestamp so the chapter is planned and displayed as studied normally.
 */
export function isChapterLectureCovered(
	chapter: Pick<
		NaturalChapter,
		"externallyCoveredAt" | "lectureFollowAt" | "lectureCoverageRevertedAt"
	>,
): boolean {
	if (isChapterLectureFollowed(chapter)) return false;
	if (hasLectureTimestamp(chapter.lectureCoverageRevertedAt)) return false;
	return hasLectureTimestamp(chapter.externallyCoveredAt);
}

/** The editable lecture choice stored on a chapter, ignoring same-day skips. */
export function resolveStoredLectureChoice(
	chapter: Pick<
		NaturalChapter,
		"externallyCoveredAt" | "lectureFollowAt" | "lectureCoverageRevertedAt"
	>,
): "follow" | "confirm" | null {
	if (isChapterLectureFollowed(chapter)) return "follow";
	if (isChapterLectureCovered(chapter)) return "confirm";
	return null;
}

function resolveExternalSyncChapterId(
	event: EpistemicEvent,
	sortedChapterIds: ReadonlyArray<string>,
): string | null {
	for (const chapterId of sortedChapterIds) {
		if (event.eventId.startsWith(`external_sync:${chapterId}:`)) return chapterId;
	}
	return null;
}

/**
 * Effective planning projection of the append-only ledger.
 *
 * Raw history is never modified. When a chapter's coverage choice was explicitly
 * reverted (followed lecture, or confirm cleared by skip/follow), only that
 * chapter's own `external_sync` events are ignored for replay/planning. Events
 * for other chapters or courses sharing the same node remain valid, and true
 * mastery evidence is never filtered.
 */
export function projectEffectiveEpistemicEvents(
	events: ReadonlyArray<EpistemicEvent>,
	chapters: ReadonlyArray<
		Pick<
			NaturalChapter,
			| "chapterId"
			| "courseId"
			| "externallyCoveredAt"
			| "lectureFollowAt"
			| "lectureCoverageRevertedAt"
		>
	>,
): ReadonlyArray<EpistemicEvent> {
	const revertedChapterIds = new Set<string>();
	for (const chapter of chapters) {
		const follow = isChapterLectureFollowed(chapter);
		const reverted =
			!follow &&
			!isChapterLectureCovered(chapter) &&
			hasLectureTimestamp(chapter.lectureCoverageRevertedAt);
		if (follow || reverted) revertedChapterIds.add(chapter.chapterId);
	}
	if (revertedChapterIds.size === 0) return events;
	const chaptersById = new Map(chapters.map((chapter) => [chapter.chapterId, chapter]));
	const sortedChapterIds = [...chaptersById.keys()].sort(
		(a, b) => b.length - a.length || a.localeCompare(b),
	);
	const filtered = events.filter((event) => {
		if (event.sourceKind !== "external_sync") return true;
		const chapterId = resolveExternalSyncChapterId(event, sortedChapterIds);
		if (!chapterId || !revertedChapterIds.has(chapterId)) return true;
		const chapter = chaptersById.get(chapterId)!;
		// Do not touch a legacy event attributed to another course.
		if (event.courseId && event.courseId !== chapter.courseId) return true;
		return false;
	});
	const meta = getEpistemicEventsMeta(events);
	if (meta) {
		const filterInputs = [...chapters]
			.map((chapter) => ({
				chapterId: chapter.chapterId,
				courseId: chapter.courseId,
				reverted: revertedChapterIds.has(chapter.chapterId),
			}))
			.sort((a, b) => a.chapterId.localeCompare(b.chapterId));
		const filterKey = createHash("sha256")
			.update(JSON.stringify(filterInputs))
			.digest("hex");
		setEpistemicEventsMeta(filtered, {
			revision: `${meta.revision}:project:${filterKey}`,
			timestampsValid: meta.timestampsValid,
		});
	}
	return filtered;
}
