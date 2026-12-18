/**
 * Epistemic event & derived learner state contracts (Cognitive Harness 2.0, §2.2).
 *
 * Pure types for append-only epistemic events, 3D learner node state
 * (FSRS-6 × Tier/repCoverage × Fluency EMA), and recurring error entries.
 */

import type { MemoryPoolId } from "./hypergraph.ts";

export type AttributionStatus = "demonstrated" | "bypassed" | "slipped" | "failed";

export type ErrorKind =
	| "cue_miss"
	| "discrimination_error"
	| "execution_slip"
	| "careless"
	| "structural"
	| "regime_bypassed";

export type EpistemicSourceKind =
	| "teach_check"
	| "practice"
	| "flashcard"
	| "code_defense"
	| "micro_repair"
	| "external_sync"
	| "section_summary"
	| "session_complete";

export type EpistemicGrounding =
	| "unseen"
	| "imported_only"
	| "externally_covered"
	| "derived_once"
	| "multiply_grounded";

export type EpistemicTier = 0 | 1 | 2 | 3;

export type SchedulingPolicy = "active" | "dormant" | "shadow_retired";

export interface FsrsCardState {
	due: number;
	stability: number;
	difficulty: number;
	/** Virtual time anchor t_last* in epoch ms (null while unseen). */
	lastAnchorMs: number | null;
	/** Consecutive FIRe implicit deferral streak. */
	implicitStreak: number;
	reps: number;
	lapses: number;
	/** 0=New, 1=Learning, 2=Review, 3=Relearning */
	state: 0 | 1 | 2 | 3;
}

export interface EpistemicEvent {
	/** Idempotent key: `${chatId}:${persistedToolCallId}:${nodeId}` (or persistedMessageId). */
	eventId: string;
	timestamp: string;
	courseId?: string;
	memoryPoolId?: MemoryPoolId;
	sourceKind: EpistemicSourceKind;
	nodeId: string;
	status: AttributionStatus;
	errorKind?: ErrorKind;
	/** Locked reasoning chain id used for FIRe credit propagation. */
	targetChainId?: string;
	tierEvaluated: EpistemicTier;
	repUsed?: { input: string; output: string };
	/** Direct unassisted attempt without dontKnow (triggers hypercorrection when wrong). */
	directAttempt: boolean;
	hintRung: 0 | 1 | 2 | 3 | 4 | 5;
	/** Timed drill latency in ms (written by Q6 fast drills). */
	latencyMs?: number;
	/** Optional learner self-reported confidence ∈ [0, 1] for calibration tracking. */
	confidence?: number;
	/** Optional misconception identifier recorded for tracking/resolution. */
	misconceptionTag?: string;
	/** Optional regime predicate verified or violated during the event. */
	regimeTag?: string;
	/** Marks a boundary/special-case counterexample failure stripped from core on split_into. */
	isCounterexample?: boolean;
	fireCredit?: { fromConclusionId: string; proofDistance: number; weight: number };
}

export interface MicroRepairState {
	/** True while an error cycle is awaiting a clean independent pass. */
	active: boolean;
	/** Number of spaced retest intervals already consumed (0 = first next-day repair). */
	stage: number;
	/** Earliest epoch ms when the next auto micro_repair may be scheduled. */
	dueAtMs: number | null;
	/** Timestamp of the latest qualifying error in this cycle. */
	lastErrorAtMs: number | null;
	/** Strongest learner confidence reported on a qualifying error in this cycle. */
	confidence: number | null;
	/** High-confidence errors are prioritized for the delayed retest. */
	highConfidence: boolean;
}

export interface DerivedNodeState {
	nodeId: string;
	grounding: EpistemicGrounding;
	tier: EpistemicTier;
	regimeVerified: boolean;
	schedulingPolicy: SchedulingPolicy;
	fsrs: FsrsCardState;
	repCoverage: Record<string, boolean>;
	/** Operational fluency EMA φ_v ∈ [0, 1]. */
	fluencyEma: number;
	/** Hint reliance EMA ∈ [0, 1]. */
	hintReliance: number;
	activeMisconceptions: string[];
	/** Spaced auto micro-repair schedule derived from mastery evidence. */
	microRepair?: MicroRepairState;
}

export interface RecurringErrorEntry {
	id: string;
	nodeId?: string;
	courseId?: string;
	errorKind: ErrorKind;
	pattern: string;
	count: number;
	firstSeenAt: string;
	lastSeenAt: string;
}
