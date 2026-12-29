/**
 * Lossless epistemic state replay (Cognitive Harness 2.0, §2.2, §3.1, §4).
 *
 * Projects append-only EpistemicEvent ledgers through TombstoneEntry and
 * CrossScopeEdge history while enforcing the three conservative projection laws:
 *  1. `split_into(fromId -> [coreId, deltaId])`: `coreId` inherits history with
 *     counterexample/boundary-exception records stripped; `deltaId` is forced to `unseen`.
 *  2. `regime_narrowed(nodeId, addedRegimes)`: preserves FSRS `stability`, caps
 *     `tier = Math.min(tier, 1)`, and resets `regimeVerified = false`.
 *  3. `merge_into(fromIds -> toId)`: replays merged events chronologically, taking
 *     the conservative lower bound on `stability` on conflict and unioning
 *     `activeMisconceptions`.
 */

import type {
	EpistemicEvent,
	EpistemicTier,
	DerivedNodeState,
} from "../contracts/epistemic.ts";
import type { CrossScopeEdge, TombstoneEntry } from "../contracts/hypergraph.ts";
import { resolveTombstoneChain } from "../hypergraph/tombstones.ts";
import { isMasteryEvidenceEvent } from "./evidence.ts";
import {
	advanceMicroRepairState,
	createInitialMicroRepairState,
	mergeMicroRepairStates,
} from "./micro-repair.ts";

const MS_PER_DAY = 86_400_000;
const FLUENCY_ALPHA = 0.3;
const HINT_ALPHA = 0.3;

/** Generic error-KIND tags (no named misconception behind them). A clean
 *  unassisted demonstration retires these: the failure class was real but
 *  is now disproven. Named misconceptions and `confusable:*` tags survive
 *  until their own evidence clears them. */
const GENERIC_ERROR_KIND_TAGS: ReadonlySet<string> = new Set([
	"structural",
	"cue_miss",
	"execution_slip",
	"careless",
	"discrimination_error",
]);

export function createInitialDerivedNodeState(nodeId: string): DerivedNodeState {
	return {
		nodeId,
		grounding: "unseen",
		tier: 0,
		regimeVerified: false,
		schedulingPolicy: "active",
		fsrs: {
			due: 0,
			stability: 0,
			difficulty: 0,
			lastAnchorMs: null,
			implicitStreak: 0,
			reps: 0,
			lapses: 0,
			state: 0,
		},
		repCoverage: {},
		fluencyEma: 0,
		hintReliance: 0,
		activeMisconceptions: [],
		microRepair: createInitialMicroRepairState(),
	};
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function parseTimestampMs(iso: string, fallbackMs: number): number {
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function isCounterexampleEvent(event: EpistemicEvent): boolean {
	if (event.isCounterexample === true) return true;
	if (event.errorKind === "regime_bypassed") return true;
	if (
		event.misconceptionTag !== undefined &&
		/counterexample|special_case|edge_case|boundary/i.test(event.misconceptionTag)
	) {
		return true;
	}
	return false;
}

function updateFluencySample(event: EpistemicEvent): number {
	switch (event.status) {
		case "demonstrated": {
			const base = event.hintRung === 0 ? 1.0 : Math.max(0.4, 1.0 - 0.12 * event.hintRung);
			if (
				typeof event.latencyMs === "number" &&
				Number.isFinite(event.latencyMs) &&
				event.latencyMs > 600_000
			) {
				// Gentle bounded damping for very slow solves (>10 min -> min 0.75x at >=20 min).
				const extraMin = (event.latencyMs - 600_000) / 60_000;
				const timeFactor = clamp(1 - 0.025 * extraMin, 0.75, 1.0);
				return base * timeFactor;
			}
			return base;
		}
		case "slipped":
			return 0.35;
		case "bypassed":
			return 0.2;
		case "failed":
			return 0.0;
	}
}

function updateHintSample(event: EpistemicEvent): number {
	const base = clamp(event.hintRung / 5, 0, 1);
	if (!event.directAttempt && base === 0 && event.status !== "demonstrated") {
		return 0.2;
	}
	return base;
}

function isCleanUnassistedDemo(event: EpistemicEvent): boolean {
	return (
		event.status === "demonstrated" &&
		event.directAttempt &&
		event.hintRung === 0 &&
		!event.errorKind
	);
}

/**
 * Applies a diagnostic-only verified `section_summary` regime signal without
 * altering FSRS state, grounding, tier, fluency, or hint reliance.
 */
function applySectionSummaryRegimeSignal(
	prev: DerivedNodeState,
	event: EpistemicEvent,
): DerivedNodeState {
	if (event.sourceKind !== "section_summary" || event.status !== "demonstrated" || !event.regimeTag) {
		return prev;
	}
	if (prev.regimeVerified && !prev.activeMisconceptions.includes("regime_bypassed")) {
		return prev;
	}
	const activeMisconceptions = prev.activeMisconceptions.filter((t) => t !== "regime_bypassed");
	return {
		...prev,
		regimeVerified: true,
		fsrs: { ...prev.fsrs },
		repCoverage: { ...prev.repCoverage },
		activeMisconceptions,
	};
}

/**
 * Pure single-event state transition shared by full replay and $O(1)$ incremental refresh.
 */
export function reduceNodeStateWithEvent(
	prev: DerivedNodeState,
	event: EpistemicEvent,
	nowMs: number,
	confusableNeighborIds: ReadonlyArray<string> = [],
	cleanDemoStreak: number = 0,
): DerivedNodeState {
	if (event.sourceKind === "section_summary") {
		return applySectionSummaryRegimeSignal(prev, event);
	}
	if (!isMasteryEvidenceEvent(event)) return prev;
	const eventMs = parseTimestampMs(event.timestamp, nowMs);
	const fsrs = { ...prev.fsrs };
	const microRepair = advanceMicroRepairState(prev.microRepair, event, eventMs);
	const repCoverage = { ...prev.repCoverage };
	const activeMisconceptions = [...prev.activeMisconceptions];
	const priorReps = fsrs.reps;

	let grounding = prev.grounding;
	let tier: EpistemicTier = prev.tier;
	let regimeVerified = prev.regimeVerified;

	const elapsedDays =
		fsrs.lastAnchorMs !== null ? Math.max(0, (eventMs - fsrs.lastAnchorMs) / MS_PER_DAY) : 0;

	if (event.sourceKind === "external_sync") {
		if (grounding === "unseen" || grounding === "imported_only") {
			grounding = "externally_covered";
		}
	}

	if (event.status === "demonstrated") {
		if (event.errorKind === "regime_bypassed") {
			// Bypassed regime never grants full grounding or FIRe stability promotion.
			regimeVerified = false;
			tier = Math.min(tier, 1) as EpistemicTier;
			fsrs.implicitStreak = 0;
			fsrs.lastAnchorMs = eventMs;
			if (!activeMisconceptions.includes("regime_bypassed")) {
				activeMisconceptions.push("regime_bypassed");
			}
		} else {
			if (
				grounding === "unseen" ||
				grounding === "imported_only" ||
				grounding === "externally_covered"
			) {
				grounding = "derived_once";
			} else if (grounding === "derived_once" && priorReps >= 1) {
				grounding = "multiply_grounded";
			}

			if (event.fireCredit) {
				const dampedWeight = Math.min(
					0.7,
					event.fireCredit.weight * Math.pow(0.65, fsrs.implicitStreak),
				);
				const targetS = fsrs.stability > 0 ? fsrs.stability * 2.2 : 3.0;
				const nextS =
					fsrs.stability > 0
						? fsrs.stability + dampedWeight * (targetS - fsrs.stability)
						: Math.max(1.0, dampedWeight * 3.0);
				fsrs.stability = Math.max(0.5, nextS);
				fsrs.implicitStreak += 1;
				fsrs.reps = Math.max(1, fsrs.reps + 1);
				fsrs.state = fsrs.state === 0 ? 2 : fsrs.state;
				fsrs.lastAnchorMs = eventMs;
				fsrs.due = eventMs + fsrs.stability * MS_PER_DAY;
			} else {
				fsrs.implicitStreak = 0;
				fsrs.reps += 1;
				const baseDifficulty = fsrs.difficulty > 0 ? fsrs.difficulty : 5.0;
				const diffDelta = event.hintRung === 0 ? -0.25 : 0.15 * event.hintRung;
				fsrs.difficulty = clamp(baseDifficulty + diffDelta, 1, 10);

				if (fsrs.stability <= 0) {
					fsrs.stability =
						event.hintRung === 0 ? 3.0 : Math.max(1.0, 2.5 - 0.3 * event.hintRung);
				} else {
					const ratio = clamp(elapsedDays / Math.max(1, fsrs.stability) + 0.5, 0.25, 2.0);
					const hintFactor = event.hintRung === 0 ? 1.0 : 0.7;
					const growth = 1 + (1.2 - 0.08 * fsrs.difficulty) * ratio * hintFactor;
					fsrs.stability = Math.max(fsrs.stability, fsrs.stability * growth);
				}
				fsrs.state = 2;
				fsrs.lastAnchorMs = eventMs;
				fsrs.due = eventMs + fsrs.stability * MS_PER_DAY;
			}

			if (event.tierEvaluated > tier) {
				tier = event.tierEvaluated;
			}
			if (event.regimeTag !== undefined || event.tierEvaluated >= 2) {
				regimeVerified = true;
			}
			if (event.repUsed) {
				repCoverage[`${event.repUsed.input}->${event.repUsed.output}`] = true;
			}

			if (event.directAttempt && event.hintRung === 0) {
				if (event.misconceptionTag) {
					const idx = activeMisconceptions.indexOf(event.misconceptionTag);
					if (idx >= 0) activeMisconceptions.splice(idx, 1);
				}
				if (regimeVerified) {
					const rbIdx = activeMisconceptions.indexOf("regime_bypassed");
					if (rbIdx >= 0) activeMisconceptions.splice(rbIdx, 1);
				}
				// A generic error-class tag must not pin the node in micro_repair forever.
				for (let i = activeMisconceptions.length - 1; i >= 0; i--) {
					if (GENERIC_ERROR_KIND_TAGS.has(activeMisconceptions[i]!)) {
						activeMisconceptions.splice(i, 1);
					}
				}
				// Retire stale named misconceptions after 2 consecutive clean unassisted demos.
				if (cleanDemoStreak >= 2 && !event.errorKind) {
					for (let i = activeMisconceptions.length - 1; i >= 0; i--) {
						const tag = activeMisconceptions[i]!;
						if (tag === "regime_bypassed" || tag.startsWith("confusable:")) continue;
						activeMisconceptions.splice(i, 1);
					}
				}
			}
		}
	} else if (event.status === "slipped") {
		// Execution slips degrade fluency EMA without penalizing FSRS difficulty D.
		fsrs.implicitStreak = 0;
		fsrs.lastAnchorMs = eventMs;
		if (event.misconceptionTag && !activeMisconceptions.includes(event.misconceptionTag)) {
			activeMisconceptions.push(event.misconceptionTag);
		}
	} else if (event.status === "bypassed") {
		fsrs.implicitStreak = 0;
		fsrs.reps += 1;
		fsrs.lastAnchorMs = eventMs;
		fsrs.due = eventMs + Math.max(0.5, fsrs.stability * 0.5) * MS_PER_DAY;
		if (event.errorKind === "regime_bypassed") {
			regimeVerified = false;
			tier = Math.min(tier, 1) as EpistemicTier;
		}
		const tag = event.misconceptionTag ?? event.errorKind;
		if (tag && !activeMisconceptions.includes(tag)) {
			activeMisconceptions.push(tag);
		}
	} else {
		// failed
		fsrs.implicitStreak = 0;
		fsrs.reps += 1;
		fsrs.lapses += 1;
		fsrs.state = 3;
		if (
			event.errorKind === undefined ||
			event.errorKind === "cue_miss" ||
			event.errorKind === "structural"
		) {
			const baseD = fsrs.difficulty > 0 ? fsrs.difficulty : 5.0;
			fsrs.difficulty = clamp(baseD + 0.8, 1, 10);
		}
		fsrs.stability = fsrs.stability > 0 ? Math.max(0.5, fsrs.stability * 0.35) : 0.5;
		fsrs.lastAnchorMs = eventMs;
		fsrs.due = eventMs + fsrs.stability * MS_PER_DAY;

		if (event.errorKind === "regime_bypassed") {
			regimeVerified = false;
			tier = Math.min(tier, 1) as EpistemicTier;
		} else if (event.tierEvaluated <= tier && tier > 0) {
			tier = Math.max(0, tier - 1) as EpistemicTier;
		}

		const tag = event.misconceptionTag ?? event.errorKind;
		if (tag && !activeMisconceptions.includes(tag)) {
			activeMisconceptions.push(tag);
		}
		if (event.errorKind === "discrimination_error") {
			for (const neighborId of confusableNeighborIds) {
				const confTag = `confusable:${neighborId}`;
				if (!activeMisconceptions.includes(confTag)) {
					activeMisconceptions.push(confTag);
				}
			}
		}
	}

	const fluencySample = updateFluencySample(event);
	const fluencyEma = clamp(
		priorReps === 0 && prev.fluencyEma === 0
			? fluencySample
			: (1 - FLUENCY_ALPHA) * prev.fluencyEma + FLUENCY_ALPHA * fluencySample,
		0,
		1,
	);

	const hintSample = updateHintSample(event);
	const hintReliance = clamp(
		priorReps === 0 && prev.hintReliance === 0
			? hintSample
			: (1 - HINT_ALPHA) * prev.hintReliance + HINT_ALPHA * hintSample,
		0,
		1,
	);

	return {
		nodeId: prev.nodeId,
		grounding,
		tier,
		regimeVerified,
		schedulingPolicy: prev.schedulingPolicy,
		fsrs,
		repCoverage,
		fluencyEma,
		hintReliance,
		activeMisconceptions,
		microRepair,
	};
}

function buildConfusableLookup(
	crossEdges: ReadonlyArray<CrossScopeEdge>,
	tombstones: ReadonlyArray<TombstoneEntry>,
): Map<string, string[]> {
	const map = new Map<string, string[]>();
	for (const edge of crossEdges) {
		if (edge.kind !== "confusable_with" && edge.kind !== "homonym_conflict") continue;
		const a = resolveTombstoneChain(edge.fromNodeId, tombstones);
		const b = resolveTombstoneChain(edge.toNodeId, tombstones);
		if (a === b) continue;
		const listA = map.get(a);
		if (listA) {
			if (!listA.includes(b)) listA.push(b);
		} else {
			map.set(a, [b]);
		}
		const listB = map.get(b);
		if (listB) {
			if (!listB.includes(a)) listB.push(a);
		} else {
			map.set(b, [a]);
		}
	}
	return map;
}

function resolveDynamicId(id: string, redirectMap: ReadonlyMap<string, string>): string {
	let current = id;
	const visited = new Set<string>([current]);
	while (redirectMap.has(current)) {
		const next = redirectMap.get(current)!;
		if (visited.has(next)) break;
		visited.add(next);
		current = next;
	}
	return current;
}

function replayPlainSequence(
	nodeId: string,
	events: ReadonlyArray<EpistemicEvent>,
	nowMs: number,
	confusableNeighbors: ReadonlyArray<string>,
): DerivedNodeState {
	let state = createInitialDerivedNodeState(nodeId);
	let cleanDemoStreak = 0;
	const sorted = [...events].sort((a, b) =>
		parseTimestampMs(a.timestamp, nowMs) - parseTimestampMs(b.timestamp, nowMs),
	);
	for (const event of sorted) {
		if (event.sourceKind === "section_summary") {
			state = applySectionSummaryRegimeSignal(state, event);
			continue;
		}
		if (isCleanUnassistedDemo(event)) cleanDemoStreak += 1;
		else cleanDemoStreak = 0;
		state = reduceNodeStateWithEvent(state, event, nowMs, confusableNeighbors, cleanDemoStreak);
	}
	return state;
}

type TimelineItem =
	| { tsMs: number; kindOrder: 0; seq: number; kind: "event"; event: EpistemicEvent }
	| { tsMs: number; kindOrder: 1; seq: number; kind: "tombstone"; tombstone: TombstoneEntry };

/**
 * Deterministically replays epistemic events across tombstones and cross-scope edges.
 */
export interface ReplayEpistemicOptions {
	/** Restrict replay to events explicitly attributed to this course. Legacy
	 *  events without courseId stay in the global view only. */
	courseId?: string;
	/** Optional additional allow-list of tombstone-resolved node ids. */
	allowedNodeIds?: ReadonlySet<string>;
}

export function replayEpistemicState(
	events: ReadonlyArray<EpistemicEvent>,
	tombstones: ReadonlyArray<TombstoneEntry> = [],
	crossEdges: ReadonlyArray<CrossScopeEdge> = [],
	nowMs: number = Date.now(),
	options: ReplayEpistemicOptions = {},
): Map<string, DerivedNodeState> {
	const dedupedEvents: EpistemicEvent[] = [];
	const seenEventIds = new Set<string>();
	for (const event of events) {
		const isVerifiedSummary =
			event.sourceKind === "section_summary" &&
			event.status === "demonstrated" &&
			Boolean(event.regimeTag);
		if (!isMasteryEvidenceEvent(event) && !isVerifiedSummary) continue;
		if (options.courseId !== undefined && event.courseId !== options.courseId) continue;
		if (
			options.allowedNodeIds !== undefined &&
			!options.allowedNodeIds.has(resolveTombstoneChain(event.nodeId, tombstones))
		) continue;
		if (seenEventIds.has(event.eventId)) continue;
		seenEventIds.add(event.eventId);
		dedupedEvents.push(event);
	}

	const confusableMap = buildConfusableLookup(crossEdges, tombstones);
	const timeline: TimelineItem[] = [];
	let seq = 0;

	for (const event of dedupedEvents) {
		timeline.push({
			tsMs: parseTimestampMs(event.timestamp, nowMs),
			kindOrder: 0,
			seq: seq++,
			kind: "event",
			event,
		});
	}
	for (const tombstone of tombstones) {
		timeline.push({
			tsMs: parseTimestampMs(tombstone.createdAt, nowMs),
			kindOrder: 1,
			seq: seq++,
			kind: "tombstone",
			tombstone,
		});
	}

	timeline.sort((a, b) =>
		a.tsMs !== b.tsMs
			? a.tsMs - b.tsMs
			: a.kindOrder !== b.kindOrder
				? a.kindOrder - b.kindOrder
				: a.seq - b.seq,
	);

	const states = new Map<string, DerivedNodeState>();
	const historyByNode = new Map<string, EpistemicEvent[]>();
	const cleanStreakByNode = new Map<string, number>();
	const redirectMap = new Map<string, string>();

	for (const item of timeline) {
		if (item.kind === "event") {
			const targetId = resolveDynamicId(item.event.nodeId, redirectMap);
			const prev = states.get(targetId) ?? createInitialDerivedNodeState(targetId);
			if (item.event.sourceKind === "section_summary") {
				const next = applySectionSummaryRegimeSignal(prev, item.event);
				if (next !== prev) states.set(targetId, next);
				const hist = historyByNode.get(targetId);
				if (hist) hist.push(item.event);
				else historyByNode.set(targetId, [item.event]);
				continue;
			}
			const nextStreak = isCleanUnassistedDemo(item.event)
				? (cleanStreakByNode.get(targetId) ?? 0) + 1
				: 0;
			cleanStreakByNode.set(targetId, nextStreak);
			const neighbors = confusableMap.get(targetId) ?? [];
			const next = reduceNodeStateWithEvent(prev, item.event, nowMs, neighbors, nextStreak);
			states.set(targetId, next);

			const hist = historyByNode.get(targetId);
			if (hist) hist.push(item.event);
			else historyByNode.set(targetId, [item.event]);
			continue;
		}

		const tb = item.tombstone;
		if (tb.kind === "regime_narrowed") {
			const targetId = resolveDynamicId(tb.nodeId, redirectMap);
			const prev = states.get(targetId) ?? createInitialDerivedNodeState(targetId);
			states.set(targetId, {
				...prev,
				fsrs: { ...prev.fsrs },
				repCoverage: { ...prev.repCoverage },
				activeMisconceptions: [...prev.activeMisconceptions],
				// Conservative projection law: keep stability, cap tier <= 1, reset regimeVerified.
				tier: Math.min(prev.tier, 1) as EpistemicTier,
				regimeVerified: false,
			});
			continue;
		}

		if (tb.kind === "split_into") {
			const sourceId = resolveDynamicId(tb.fromId, redirectMap);
			const rawHistory = historyByNode.get(sourceId) ?? [];
			const coreHistory = rawHistory.filter((e) => !isCounterexampleEvent(e));
			const coreState = replayPlainSequence(
				tb.coreId,
				coreHistory,
				nowMs,
				confusableMap.get(tb.coreId) ?? [],
			);

			if (sourceId !== tb.coreId) {
				states.delete(sourceId);
				redirectMap.set(sourceId, tb.coreId);
			}
			if (tb.fromId !== tb.coreId) {
				redirectMap.set(tb.fromId, tb.coreId);
			}
			states.set(tb.coreId, coreState);
			historyByNode.set(tb.coreId, coreHistory);

			// Conservative projection law: deltaId is forcibly initialized to unseen.
			states.set(tb.deltaId, createInitialDerivedNodeState(tb.deltaId));
			historyByNode.set(tb.deltaId, []);
			continue;
		}

		if (tb.kind === "merge_into") {
			const participatingIds = [
				...new Set([
					...tb.fromIds.map((id) => resolveDynamicId(id, redirectMap)),
					tb.toId,
				]),
			];

			const participatingStates = participatingIds
				.map((id) => states.get(id))
				.filter((s): s is DerivedNodeState => s !== undefined);

			const combinedMap = new Map<string, EpistemicEvent>();
			for (const id of participatingIds) {
				for (const ev of historyByNode.get(id) ?? []) {
					if (!combinedMap.has(ev.eventId)) combinedMap.set(ev.eventId, ev);
				}
			}
			const combinedHistory = [...combinedMap.values()].sort(
				(a, b) =>
					parseTimestampMs(a.timestamp, nowMs) - parseTimestampMs(b.timestamp, nowMs),
			);

			const replayed = replayPlainSequence(
				tb.toId,
				combinedHistory,
				nowMs,
				confusableMap.get(tb.toId) ?? [],
			);

			const seenStates = participatingStates.filter(
				(s) => s.fsrs.reps > 0 || s.grounding !== "unseen",
			);

			const mergedMisconceptions = new Set<string>(replayed.activeMisconceptions);
			const mergedRepCoverage: Record<string, boolean> = { ...replayed.repCoverage };
			for (const s of participatingStates) {
				for (const m of s.activeMisconceptions) mergedMisconceptions.add(m);
				for (const [k, v] of Object.entries(s.repCoverage)) {
					if (v) mergedRepCoverage[k] = true;
				}
			}

			let finalState = replayed;
			if (seenStates.length > 0) {
				const minStability = Math.min(
					replayed.fsrs.stability,
					...seenStates.map((s) => s.fsrs.stability),
				);
				const maxDifficulty = Math.max(
					replayed.fsrs.difficulty,
					...seenStates.map((s) => s.fsrs.difficulty),
				);
				const minFluency = Math.min(
					replayed.fluencyEma,
					...seenStates.map((s) => s.fluencyEma),
				);
				const maxHintReliance = Math.max(
					replayed.hintReliance,
					...seenStates.map((s) => s.hintReliance),
				);
				const minTier = Math.min(
					replayed.tier,
					...seenStates.map((s) => s.tier),
				) as EpistemicTier;
				const mergedMicroRepair = mergeMicroRepairStates([
					replayed.microRepair,
					...seenStates.map((s) => s.microRepair),
				]);

				finalState = {
					...replayed,
					tier: minTier,
					regimeVerified:
						replayed.regimeVerified && seenStates.every((s) => s.regimeVerified),
					fsrs: {
						...replayed.fsrs,
						stability: minStability,
						difficulty: maxDifficulty,
						due:
							replayed.fsrs.lastAnchorMs !== null
								? replayed.fsrs.lastAnchorMs + minStability * MS_PER_DAY
								: replayed.fsrs.due,
					},
					repCoverage: mergedRepCoverage,
					fluencyEma: minFluency,
					hintReliance: maxHintReliance,
					activeMisconceptions: [...mergedMisconceptions],
					microRepair: mergedMicroRepair,
				};
			} else {
				finalState = {
					...replayed,
					repCoverage: mergedRepCoverage,
					activeMisconceptions: [...mergedMisconceptions],
					microRepair: mergeMicroRepairStates([
						replayed.microRepair,
						...participatingStates.map((s) => s.microRepair),
					]),
				};
			}

			for (const id of participatingIds) {
				if (id !== tb.toId) {
					states.delete(id);
					redirectMap.set(id, tb.toId);
				}
			}
			for (const rawFromId of tb.fromIds) {
				if (rawFromId !== tb.toId) {
					redirectMap.set(rawFromId, tb.toId);
				}
			}
			states.set(tb.toId, finalState);
			historyByNode.set(tb.toId, combinedHistory);
		}
	}

	return states;
}
