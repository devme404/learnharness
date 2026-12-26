/**
 * Bounded, revision-aware replay cache for the pure epistemic projection.
 *
 * `replayEpistemicState()` stays the pure uncached reference. This helper lets
 * hot read paths reuse an identical projection only when every semantic input
 * is accounted for:
 *  - events: revision metadata attached by the store/projection, or a content
 *    fingerprint for untagged arrays,
 *  - tombstones/cross-edges: content fingerprints (or explicit revisions),
 *  - replay options: courseId + canonical sorted allowedNodeIds,
 *  - time: `nowMs` only matters when an event/tombstone timestamp is invalid;
 *    with valid timestamps the projection is time-independent.
 *
 * Cached maps and states are canonical/private; every hit returns a fresh Map
 * with cloned DerivedNodeState values so callers cannot mutate the cache.
 */

import { createHash } from "node:crypto";
import type { DerivedNodeState, EpistemicEvent } from "../contracts/epistemic.ts";
import type { CrossScopeEdge, TombstoneEntry } from "../contracts/hypergraph.ts";
import type { EpistemicStore } from "../ports.ts";
import { replayEpistemicState, type ReplayEpistemicOptions } from "./replay.ts";

export interface EpistemicEventsMeta {
	revision: string;
	timestampsValid: boolean;
}

export interface EpistemicEventsSnapshot {
	events: EpistemicEvent[];
	revision: string;
	timestampsValid: boolean;
}

export interface CachedEpistemicRevisions {
	events?: string;
	eventsTimestampsValid?: boolean;
	tombstones?: string;
	tombstonesTimestampsValid?: boolean;
	crossEdges?: string;
}

export interface EpistemicReplayCacheStats {
	replays: number;
	hits: number;
	misses: number;
	evictions: number;
	size: number;
	maxEntries: number;
}

const eventsMetaByArray = new WeakMap<ReadonlyArray<EpistemicEvent>, EpistemicEventsMeta>();
const MAX_REPLAY_CACHE_ENTRIES = 32;
const replayCache = new Map<string, Map<string, DerivedNodeState>>();
const replayStats = {
	replays: 0,
	hits: 0,
	misses: 0,
	evictions: 0,
};

export function setEpistemicEventsMeta(
	events: EpistemicEvent[],
	meta: EpistemicEventsMeta,
): EpistemicEvent[] {
	eventsMetaByArray.set(events, meta);
	return events;
}

export function getEpistemicEventsMeta(
	events: ReadonlyArray<EpistemicEvent>,
): EpistemicEventsMeta | undefined {
	return eventsMetaByArray.get(events);
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "null";
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`;
	}
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

function digestText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function canonicalEvent(event: EpistemicEvent): string {
	return stableStringify({
		eventId: event.eventId,
		timestamp: event.timestamp,
		courseId: event.courseId,
		memoryPoolId: event.memoryPoolId,
		sourceKind: event.sourceKind,
		nodeId: event.nodeId,
		status: event.status,
		errorKind: event.errorKind,
		targetChainId: event.targetChainId,
		tierEvaluated: event.tierEvaluated,
		repUsed: event.repUsed,
		directAttempt: event.directAttempt,
		hintRung: event.hintRung,
		latencyMs: event.latencyMs,
		confidence: event.confidence,
		misconceptionTag: event.misconceptionTag,
		regimeTag: event.regimeTag,
		isCounterexample: event.isCounterexample,
		fireCredit: event.fireCredit,
	});
}

function fingerprintEpistemicEvents(events: ReadonlyArray<EpistemicEvent>): {
	revision: string;
	timestampsValid: boolean;
} {
	const hash = createHash("sha256");
	let timestampsValid = true;
	for (const event of events) {
		hash.update(canonicalEvent(event));
		hash.update("\n");
		if (timestampsValid && !Number.isFinite(Date.parse(event.timestamp))) {
			timestampsValid = false;
		}
	}
	return { revision: `content:${hash.digest("hex")}`, timestampsValid };
}

function fingerprintJsonArray(values: ReadonlyArray<unknown>): string {
	const hash = createHash("sha256");
	for (const value of values) {
		hash.update(stableStringify(value));
		hash.update("\n");
	}
	return hash.digest("hex");
}

function tombstonesTimestampsValid(tombstones: ReadonlyArray<TombstoneEntry>): boolean {
	for (const tombstone of tombstones) {
		if (!Number.isFinite(Date.parse(tombstone.createdAt))) return false;
	}
	return true;
}

/**
 * Unified read helper for hot callers: returns the events plus the revision
 * metadata needed for safe replay reuse. Works with both the fs adapter and
 * wrapper stores (e.g. the quiz-confidence recovery wrapper in stores.ts).
 */
export function readEpistemicEventsSnapshot(
	store: Pick<EpistemicStore, "readEvents">,
	includeArchived = false,
): EpistemicEventsSnapshot {
	const events = store.readEvents(includeArchived);
	const meta = getEpistemicEventsMeta(events);
	if (meta) {
		return { events, revision: meta.revision, timestampsValid: meta.timestampsValid };
	}
	const fingerprint = fingerprintEpistemicEvents(events);
	return { events, revision: fingerprint.revision, timestampsValid: fingerprint.timestampsValid };
}

function cloneDerivedNodeState(state: DerivedNodeState): DerivedNodeState {
	return {
		...state,
		fsrs: { ...state.fsrs },
		repCoverage: { ...state.repCoverage },
		activeMisconceptions: [...state.activeMisconceptions],
		...(state.microRepair
			? {
					microRepair: {
						...state.microRepair,
					},
				}
			: {}),
	};
}

function cloneStatesMap(states: ReadonlyMap<string, DerivedNodeState>): Map<string, DerivedNodeState> {
	const copy = new Map<string, DerivedNodeState>();
	for (const [nodeId, state] of states) copy.set(nodeId, cloneDerivedNodeState(state));
	return copy;
}

function buildReplayCacheKey(
	events: ReadonlyArray<EpistemicEvent>,
	tombstones: ReadonlyArray<TombstoneEntry>,
	crossEdges: ReadonlyArray<CrossScopeEdge>,
	nowMs: number,
	options: ReplayEpistemicOptions,
	revisions: CachedEpistemicRevisions,
): string {
	const eventMeta = getEpistemicEventsMeta(events);
	let eventsRevision: string;
	let eventTimesValid: boolean;
	if (revisions.events !== undefined) {
		eventsRevision = revisions.events;
		eventTimesValid =
			revisions.eventsTimestampsValid ??
			(eventMeta ? eventMeta.timestampsValid : fingerprintEpistemicEvents(events).timestampsValid);
	} else if (eventMeta) {
		eventsRevision = eventMeta.revision;
		eventTimesValid = eventMeta.timestampsValid;
	} else {
		const fingerprint = fingerprintEpistemicEvents(events);
		eventsRevision = fingerprint.revision;
		eventTimesValid = fingerprint.timestampsValid;
	}
	const tombstonesRevision =
		revisions.tombstones ?? fingerprintJsonArray(tombstones);
	const tombstoneTimesValid =
		revisions.tombstonesTimestampsValid ?? tombstonesTimestampsValid(tombstones);
	const crossEdgesRevision =
		revisions.crossEdges ?? fingerprintJsonArray(crossEdges);
	const allowedKey =
		options.allowedNodeIds === undefined
			? "*"
			: digestText([...options.allowedNodeIds].sort().join("\u0000"));
	const timeKey =
		eventTimesValid && tombstoneTimesValid ? "timestamps_valid" : `now:${String(nowMs)}`;
	const hash = createHash("sha256");
	for (const part of [
		eventsRevision,
		tombstonesRevision,
		crossEdgesRevision,
		options.courseId ?? "*",
		allowedKey,
		timeKey,
	]) {
		hash.update(part);
		hash.update("\u0001");
	}
	return hash.digest("hex");
}

export function replayEpistemicStateCached(
	events: ReadonlyArray<EpistemicEvent>,
	tombstones: ReadonlyArray<TombstoneEntry> = [],
	crossEdges: ReadonlyArray<CrossScopeEdge> = [],
	nowMs: number = Date.now(),
	options: ReplayEpistemicOptions = {},
	revisions: CachedEpistemicRevisions = {},
): Map<string, DerivedNodeState> {
	const key = buildReplayCacheKey(events, tombstones, crossEdges, nowMs, options, revisions);
	const cached = replayCache.get(key);
	if (cached) {
		// Refresh LRU order.
		replayCache.delete(key);
		replayCache.set(key, cached);
		replayStats.hits++;
		return cloneStatesMap(cached);
	}
	replayStats.misses++;
	const computed = replayEpistemicState(events, tombstones, crossEdges, nowMs, options);
	replayStats.replays++;
	replayCache.set(key, computed);
	while (replayCache.size > MAX_REPLAY_CACHE_ENTRIES) {
		const oldest = replayCache.keys().next().value;
		if (oldest === undefined) break;
		replayCache.delete(oldest);
		replayStats.evictions++;
	}
	return cloneStatesMap(computed);
}

export function getEpistemicReplayCacheStats(): EpistemicReplayCacheStats {
	return {
		...replayStats,
		size: replayCache.size,
		maxEntries: MAX_REPLAY_CACHE_ENTRIES,
	};
}

export function resetEpistemicReplayCache(): void {
	replayCache.clear();
	replayStats.replays = 0;
	replayStats.hits = 0;
	replayStats.misses = 0;
	replayStats.evictions = 0;
}
