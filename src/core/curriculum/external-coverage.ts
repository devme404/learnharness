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

import type { NaturalChapter } from "../contracts/curriculum.ts";
import type { EpistemicEvent } from "../contracts/epistemic.ts";
import type { TombstoneEntry } from "../contracts/hypergraph.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";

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
