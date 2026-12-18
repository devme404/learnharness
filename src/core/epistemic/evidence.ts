/**
 * Mastery evidence boundary.
 *
 * Raw epistemic history is append-only and lossless: diagnostic reading
 * summaries and legacy drill attempts remain in the ledger for inspection.
 * Mastery projections (replay, incremental refresh, chapter progress, derived
 * index caches and scheduling) only consume events that count as mastery
 * evidence:
 *  - `section_summary` is diagnostic only and never proves mastery.
 *  - Legacy drill events use `eventId: "drill:..."`; new verified drills use
 *    `verified_drill:` and DO count.
 */
export const MASTERY_EVIDENCE_VERSION = 2;

export const LEGACY_DRILL_EVENT_ID_PREFIX = "drill:";
export const VERIFIED_DRILL_EVENT_ID_PREFIX = "verified_drill:";

export function isMasteryEvidenceEvent(
	event: Pick<EpistemicEventLike, "eventId" | "sourceKind">,
): boolean {
	if (event.sourceKind === "section_summary") return false;
	if (event.eventId.startsWith(LEGACY_DRILL_EVENT_ID_PREFIX)) return false;
	return true;
}

interface EpistemicEventLike {
	eventId: string;
	sourceKind: string;
}
