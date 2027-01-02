/**
 * Dtudy port extensions (thin seam) — all Dtudy-added storage ports plus the
 * minimal augmentations to upstream ports. Re-exported by ./ports.ts.
 */

import type {
	ChatKind,
	ChatRecord,
	ChatSessionKindBinding,
	JobRecord,
	LearningContext,
	GraphNode,
	GraphChain,
	CoverageEntry,
	SessionCheckpoint,
	ScopedGraphNode,
	CrossScopeEdge,
	TombstoneEntry,
	EpistemicEvent,
	DerivedNodeState,
	RecurringErrorEntry,
	Term,
	CourseScope,
	NaturalChapter,
	Milestone,
	ScheduleConstraint,
	SchedulePatch,
	CompiledDrillItem,
	LabExecutionSpec,
	LabExecutionResult,
	LocalProjectRegistration,
	LocalProjectSnapshot,
} from "./contracts.ts";
import type { CurriculumState } from "./curriculum/model.ts";
import type { CourseOutlineHistory } from "./dtudy-outline-versions.ts";
import type { CourseResearchProfile } from "./dtudy-course-research.ts";
import type { GraphStore } from "./ports.ts";

declare module "./ports.ts" {
	interface ChatWriteOptions {
		/** Lifecycle bookkeeping writes messages without reordering the sidebar. */
		preserveUpdatedAt?: boolean;
	}

	interface ChatStore {
		/** Create a session record (persisted immediately); non-teach kinds
		 *  ("practice" | "code_defense" | "free_explore") mark record.kind while
		 *  "teach"/absent stays omitted on disk for backward compatibility. */
		createChat(title: string, kind?: ChatKind, learningContext?: LearningContext, activityRef?: string, binding?: ChatSessionKindBinding): ChatRecord;
		/** Mark a session completed (ISO timestamp) or reopen it (null). Like
		 * saveSettings, this is NOT conversation activity: updatedAt stays put,
		 * so finishing/reopening never churns sidebar order. */
		setChatCompleted(id: string, completedAt: string | null): ChatRecord;
	}

	interface JobStore {
		/** Every job across all chats, newest activity first (single directory
		 * scan). Optional for injected test stores; the fs adapter always
		 * implements it. */
		listAllJobs?(): JobRecord[];
	}
}

// ─── HypergraphStore — scoped nodes, cross-scope edges, tombstones ──────────

export interface HypergraphLedgerRewriteInput {
	nodes?: Array<GraphNode | ScopedGraphNode>;
	chains?: GraphChain[];
	coverage?: CoverageEntry[];
	checkpoints?: SessionCheckpoint[];
	crossEdges?: CrossScopeEdge[];
	tombstones?: TombstoneEntry[];
}

export interface HypergraphStore extends GraphStore {
	/** Append one ScopedGraphNode line to nodes.jsonl. */
	appendScopedNode(node: ScopedGraphNode): void;
	/** Read nodes lazily lifted to ScopedGraphNode (preserving v2 fields). */
	readScopedNodes(): ScopedGraphNode[];
	/** Append one CrossScopeEdge to cross-edges.jsonl. */
	appendCrossEdge(edge: CrossScopeEdge): void;
	/** Read all valid CrossScopeEdge entries in append order. */
	readCrossEdges(): CrossScopeEdge[];
	/** Append one immutable TombstoneEntry to tombstones.jsonl. */
	appendTombstone(entry: TombstoneEntry): void;
	/** Read all valid TombstoneEntry records in append order. */
	readTombstones(): TombstoneEntry[];
	/** Atomically replace any provided subset of hypergraph ledgers. */
	rewriteHypergraphLedgers(next: HypergraphLedgerRewriteInput): void;
}

// ─── EpistemicStore — append-only cognitive event ledger & error log ────────

export interface EpistemicStore {
	/** Idempotently append events deduplicated by `eventId`; returns count of newly written events. */
	appendEvents(events: ReadonlyArray<EpistemicEvent>): number;
	/** Read events from active ledger, optionally including cold `events-archive-*.jsonl` shards. */
	readEvents(includeArchived?: boolean): EpistemicEvent[];
	/** Append one recurring error record to `error-log.jsonl`. */
	appendRecurringError(entry: RecurringErrorEntry): void;
	/** Read all valid recurring error records. */
	readRecurringErrors(): RecurringErrorEntry[];
}

// ─── CurriculumStore — L0 skeleton, chapters, milestones, schedule patches ──

export interface CurriculumCoursesSnapshot {
	courses: CourseScope[];
	chapters: NaturalChapter[];
	milestones: Milestone[];
	deferredNodeIdsByCourse?: Record<string, string[]>;
	outlineHistory?: CourseOutlineHistory;
	researchProfiles?: CourseResearchProfile[];
}

export interface CurriculumCoursesWriteOptions {
	restoredFromVersionId?: string;
	/** The named research profile to update in the same atomic file write. */
	researchProfile?: CourseResearchProfile;
}

export interface CurriculumConstraintsSnapshot {
	constraints: ScheduleConstraint[];
	patches: SchedulePatch[];
}

export interface CurriculumStore {
	readTerms(): Term[];
	writeTerms(terms: ReadonlyArray<Term>): void;
	readCourses(): CurriculumCoursesSnapshot;
	writeCourses(snapshot: CurriculumCoursesSnapshot, options?: CurriculumCoursesWriteOptions): void;
	readConstraints(): CurriculumConstraintsSnapshot;
	writeConstraints(snapshot: CurriculumConstraintsSnapshot): void;
	readState(): CurriculumState;
	writeState(state: CurriculumState): void;
}

// ─── DrillBankStore — offline pre-compiled verified drills ──────────────────

export interface DrillBankFilter {
	courseId?: string;
	nodeId?: string;
	questionType?: string;
	includeRetired?: boolean;
}

export interface DrillBankStore {
	/** Idempotently append drills deduplicated by `drillId`; returns count added. */
	appendDrills(items: ReadonlyArray<CompiledDrillItem>): number;
	/** Read compiled drills matching optional filter criteria. */
	readDrills(filter?: DrillBankFilter): CompiledDrillItem[];
	/** Atomically replace the compiled drills ledger. */
	rewriteDrills(items: ReadonlyArray<CompiledDrillItem>): void;
}

// ─── DerivedIndexPort — async worker-backed SQLite / JS BM25 + vector index ─

export type DerivedIndexDriverLevel = 1 | 2 | 3;

export interface IndexWatermark {
	ledgerName: string;
	byteOffset: number;
	lineCount: number;
	mtimeMs: number;
	updatedAt: string;
}

export interface IndexedNodeRecord {
	id: string;
	name: string;
	statement: string;
	aliases: string[];
	courseIds: string[];
	canonicalKey?: string;
	bearerEntity?: string;
	regime?: string[];
	retired?: boolean;
}

export interface IndexedPassageRecord {
	id: string;
	courseId?: string;
	sourceId?: string;
	chatId?: string;
	title?: string;
	text: string;
	nodeIds?: string[];
	updatedAt?: string;
}

export interface VectorTargetRecord {
	targetKind: "node" | "passage";
	id: string;
	text: string;
	model: string;
}

export interface VectorUpsertEntry {
	targetKind: "node" | "passage";
	id: string;
	vector: number[] | Float32Array;
	model: string;
	textHash?: string;
}

export interface NodeCandidateQuery {
	query: string;
	courseId?: string;
	limit?: number;
	queryVector?: number[] | Float32Array;
	includeRetired?: boolean;
}

export interface NodeCandidateHit {
	id: string;
	score: number;
	bm25Score?: number;
	vectorScore?: number;
}

export interface PassageCandidateQuery {
	query: string;
	courseId?: string;
	limit?: number;
	/** Max lexical candidates passed to stage-2 vector rerank (capped at 200). */
	prefilterLimit?: number;
	queryVector?: number[] | Float32Array;
}

export interface PassageCandidateHit {
	id: string;
	score: number;
	bm25Score?: number;
	vectorScore?: number;
	courseId?: string;
	text?: string;
}

export interface DerivedIndexStatus {
	level: DerivedIndexDriverLevel;
	ready: boolean;
	nodeCount: number;
	passageCount: number;
	nodeVectorCount: number;
	passageVectorCount: number;
	watermarks: Record<string, IndexWatermark>;
}

export interface DerivedIndexSyncInput {
	nodes?: ReadonlyArray<IndexedNodeRecord>;
	passages?: ReadonlyArray<IndexedPassageRecord>;
	nodeStates?: ReadonlyArray<DerivedNodeState>;
	watermarks?: ReadonlyArray<IndexWatermark>;
	retiredNodeIds?: ReadonlyArray<string>;
}

export interface DerivedIndexSyncResult {
	nodesIndexed: number;
	passagesIndexed: number;
	statesUpdated: number;
}

export interface DerivedIndexRebuildInput {
	nodes: ReadonlyArray<IndexedNodeRecord>;
	passages?: ReadonlyArray<IndexedPassageRecord>;
	nodeStates: ReadonlyArray<DerivedNodeState>;
	watermarks?: ReadonlyArray<IndexWatermark>;
	vectors?: ReadonlyArray<VectorUpsertEntry>;
	retiredNodeIds?: ReadonlyArray<string>;
}

/**
 * Rebuildable asynchronous derived index port. Every operation returns a
 * Promise and executes on a dedicated worker thread to avoid blocking the
 * main Next.js event loop.
 */
export interface DerivedIndexPort {
	getStatus(): Promise<DerivedIndexStatus>;
	syncIncremental(input: DerivedIndexSyncInput): Promise<DerivedIndexSyncResult>;
	searchNodeCandidates(query: NodeCandidateQuery): Promise<NodeCandidateHit[]>;
	searchPassageCandidates(query: PassageCandidateQuery): Promise<PassageCandidateHit[]>;
	getCachedNodeStates(nodeIds?: ReadonlyArray<string>, courseId?: string): Promise<Record<string, DerivedNodeState>>;
	upsertNodeStateDelta(states: ReadonlyArray<DerivedNodeState>, courseId?: string): Promise<number>;
	upsertVectors(entries: ReadonlyArray<VectorUpsertEntry>): Promise<number>;
	getMissingVectorTargets(model: string, targetKind?: "node" | "passage", limit?: number): Promise<VectorTargetRecord[]>;
	/** Optional bulk read of stored normalized/raw node embedding vectors. */
	getNodeVectors?(nodeIds?: ReadonlyArray<string>): Promise<Record<string, Float32Array>>;
	rebuildAll(input: DerivedIndexRebuildInput): Promise<DerivedIndexStatus>;
	close(): Promise<void>;
}

// ─── LocalProjectStore — local IDE integration & inbox queue ───────────────

export interface LocalProjectStore {
	readRegistry(): LocalProjectRegistration[];
	writeRegistry(projects: ReadonlyArray<LocalProjectRegistration>): void;
	/** Idempotently append snapshot keyed by `snapshotId`; returns true if newly appended. */
	appendSnapshot(snapshot: LocalProjectSnapshot): boolean;
	readSnapshots(projectId?: string): LocalProjectSnapshot[];
	listInboxFiles(): string[];
	readInboxSnapshot(fileName: string): LocalProjectSnapshot | null;
	deleteInboxFile(fileName: string): boolean;
}

// ─── LabRunnerPort — Track A Mini-Lab two-phase isolated runner ───────────

export interface LabRunnerPort {
	runLab(spec: LabExecutionSpec, signal?: AbortSignal): Promise<LabExecutionResult>;
	getSandboxStatus?(): {
		available: boolean;
		mode: "bwrap" | "unsandboxed" | "unavailable";
		reason?: string;
	};
}

// ─── EmbeddingClientPort — idle/nightly local embedding client ─────────────

export interface EmbeddingRequestOptions {
	model?: string;
	signal?: AbortSignal;
	batchSize?: number;
}

export interface EmbeddingClientPort {
	embedTexts(texts: ReadonlyArray<string>, options?: EmbeddingRequestOptions): Promise<Float32Array[]>;
	isAvailable(): Promise<boolean>;
	dispose(): Promise<void>;
}

