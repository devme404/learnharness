/**
 * Storage ports (the hexagonal seams — vision §1 "storage stays swappable").
 *
 * One port per ENTITY, with domain operations — never one generic
 * key/value interface. Core and the service layer that orbits it code
 * against these types only; concrete adapters live in src/store/ (fs
 * JSON/JSONL today, SQLite drop-in later) and are wired exactly once, in
 * the composition root (src/server/stores.ts). Dependencies point one way:
 * adapters may import core; core NEVER imports an adapter.
 */

import type { LhMessage } from "./native-messages.ts";
import type { AntigravityResumeReference, StoredChatRecord, StoredPluginAgentRecord } from "./antigravity-resume.ts";
import type { PluginTaskRecord } from "./plugin-workers.ts";
import type {
	ChatKind,
	LearningContext,
	ChatRecord,
	ImageSnapshot,
	ChatSettings,
	ChatSummary,
	GraphChain,
	GraphNode,
	JobKind,
	JobRecord,
	PluginJobMetadata,
	ExtractionRunUsage,
	PlanTree,
	Position,
	CoverageEntry,
	SessionCheckpoint,
	SideChatThread,
	TurnUsage,
	NotesSource,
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
import type { UserSettings } from "./settings.ts";
import type { Theme, ThemeFile } from "./themes.ts";

// ─── Plugin sessions — plugin-owned data, separate from core chats ──────────

/** One writer per plugin directory. Failed atomic replacements must throw. */
export interface PluginAgentRecordStore {
	/** Stable host-owned plugin storage namespace; never exposed to plugins. */
	readonly resumeNamespace: string;
	list(): StoredPluginAgentRecord[];
	get(id: string): StoredPluginAgentRecord | null;
	save(record: StoredPluginAgentRecord): void;
}

/** One writer per plugin task directory; accepted results require an atomic save. */
export interface PluginTaskRecordStore {
	list(): PluginTaskRecord[];
	get(id: string): PluginTaskRecord | null;
	save(record: PluginTaskRecord): void;
}

// ─── ChatStore — the session record's home (data/chats) ─────────────────────

export interface ChatWriteOptions {
	/** Native ACP input and settlement must commit by rename, even without a resume reference. */
	nativeSettlement?: boolean;
	/** Lifecycle bookkeeping writes messages without reordering the sidebar. */
	preserveUpdatedAt?: boolean;
}

export interface ChatStore {
	/** Create a session record (persisted immediately); non-teach kinds
	 *  ("practice" | "code_defense" | "free_explore") mark record.kind while
	 *  "teach"/absent stays omitted on disk for backward compatibility. */
	createChat(title: string, kind?: ChatKind, learningContext?: LearningContext, activityRef?: string): ChatRecord;
	/** The full record, or null if unknown id / corrupt file. */
	getChat(id: string): StoredChatRecord | null;
	/** Local provider resume cache; absent clears it without changing activity. */
	saveAntigravityResume(id: string, reference?: AntigravityResumeReference): void;
	/** All sessions, newest activity first (the sidebar's list view). */
	listChats(projectMessages?: (record: StoredChatRecord) => readonly LhMessage[]): ChatSummary[];
	/** Persist the full native message list (the record IS the agent
	 * state — Wave B, owner-approved 2026-09-26). `preserveUpdatedAt` is for
	 * lifecycle bookkeeping (silent dismissals written while finishing):
	 * the message list moves without reordering the sidebar. */
	saveMessages(id: string, messages: LhMessage[], options?: ChatWriteOptions): void;
	/** Save a processed picture once, without changing conversation activity/order. */
	saveImageSnapshot(id: string, snapshotId: string, image: ImageSnapshot): void;
	/** Persist the session plan tree (plan tools call this in execute). */
	saveTree(id: string, tree: PlanTree): void;
	/** Append one usage entry to the record's turn log (the money channel,
	 * 2026-09): idempotent per turn id — each request carries its own, so
	 * a turn persisted twice appends once while continuation turns (which
	 * share a response message id) each keep their usage. */
	appendTurnUsage(id: string, entry: TurnUsage, options?: ChatWriteOptions): void;
	/** Append one extraction-run usage entry — idempotent per startedAt. */
	appendExtractionUsage(id: string, entry: ExtractionRunUsage): void;
	/** Persist the per-chat model/thinking settings (the model control).
	 *  Replace-whole: the picker sends the complete settings object. */
	saveSettings(id: string, settings: ChatSettings): void;
	/** Mark a session completed (ISO timestamp) or reopen it (null). Like
	 * saveSettings, this is NOT conversation activity: updatedAt stays put,
	 * so finishing/reopening never churns sidebar order. */
	setChatCompleted(id: string, completedAt: string | null): ChatRecord;
	/** Rename a session (the header's click-to-edit title, 2026-09-17).
	 * Like saveSettings: a rename is NOT conversation activity — updatedAt
	 * stays put, so sidebar order never churns on a rename. */
	renameChat(id: string, title: string): ChatRecord;
	/** Delete the session record entirely (session-deletion wave 6, owner
	 *  2026-09-22). False when the id is unknown. The graph-ledger purge and
	 *  job cleanup are the caller's choreography (core/graph-deletion.ts +
	 *  the DELETE route), not the store's. */
	deleteChat(id: string): boolean;
	/** Read-modify-write the record's side-question threads (inline
	 *  clarification threads, 2026-11-02) in one synchronous section — the
	 *  same per-field discipline as the usage logs, so it never clobbers a
	 *  concurrent turn's messages. Returns the stored threads, or null when
	 *  the chat is unknown (deleted mid-answer is not an error). Silent: the
	 *  side-chat service announces its own changes. Not conversation
	 *  activity — updatedAt stays put. */
	updateSideChats(id: string, update: (threads: SideChatThread[]) => SideChatThread[], options?: ChatWriteOptions): SideChatThread[] | null;
	/** Internal cache access only: never included in a public thread. */
	getSideAntigravityResume(id: string, threadId: string): AntigravityResumeReference | undefined;
	/** Compare the canonical thread and current reference before atomic write. */
	saveSideAntigravityResume(id: string, thread: SideChatThread, expected: AntigravityResumeReference | undefined, reference?: AntigravityResumeReference, messages?: SideChatThread["messages"]): void;
}

// ─── GraphStore — the append-only evidence ledgers (data/graph) ──────────────
// Chains are the stored truth (owner, 2026-09-30): nodes + reasoning
// chains; edges are a DERIVED view (core/graph.ts) and never touch this
// seam. Reads return the raw append-order lines; merging chain assertions
// by (premises, conclusion) is DERIVED in core/graph.ts — the store never
// decides. The extraction pipeline is the sole writer; this read surface
// stays.

export interface GraphStore {
	/** Append one GraphNode (ids are unique — no merging needed). */
	appendNode(node: GraphNode): void;
	/** Raw node lines in append order. */
	readNodes(): GraphNode[];

	/** Append one chain ASSERTION (a second session asserting the same
	 *  (premises, conclusion) appends another line; readers merge). */
	appendChain(assertion: GraphChain): void;
	readChains(): GraphChain[];

	/** Append one emission checkpoint. */
	appendCheckpoint(checkpoint: SessionCheckpoint): void;
	readCheckpoints(): SessionCheckpoint[];
	/** Message-granular extraction coverage (vision-extraction-coverage.md):
	 *  append-only; one line per covered message. The chat-extraction
	 *  checkpoint — "uncovered" is derived from these, never tracked. */
	appendCoverage(entry: CoverageEntry): void;
	readCoverage(): CoverageEntry[];

	/** Append one cluster-naming run's usage (graph-global money channel) —
	 *  idempotent per startedAt. */

	/** Upsert one imported-notes source record (config.SOURCES_FILE — a
	 *  JSON map, not a ledger; an upsert keeps the existing usage log). */
	upsertSource(source: NotesSource): void;
	/** Every notes source record, by id order-insensitive. */
	readSources(): NotesSource[];
	/** Remove imported-source bookkeeping only; the service removes graph traces first. */
	deleteSources(ids: ReadonlySet<string>): number;
	/** Append one run's usage to a source record — idempotent per
	 *  startedAt, mirroring ChatRecord.extractions. */
	appendSourceUsage(id: string, entry: ExtractionRunUsage): void;

	/** The layout ledger (config.POSITIONS_FILE): nodeId → resting {x,y}.
	 *  WRITTEN ONLY by the incremental settle after a merge (core/layout.ts
	 *  settleGraphLayout) — read-only for everything else. */
	readPositions(): Record<string, Position>;
	/** Replace the whole ledger (the settle is a full-graph computation). */
	writePositions(positions: Record<string, Position>): void;

	/** THE DESTRUCTIVE SEAM (session-deletion wave 6, owner 2026-09-22 —
	 *  the first non-append operation on these ledgers): atomically
	 *  replace the full contents of any subset of the six rewritable
	 *  ledgers. Each provided array is written to a temp file and renamed
	 *  over the ledger (crash-safe: a torn write never replaces the
	 *  original); absent keys leave their ledger untouched. The pure
	 *  computation is core/graph-deletion.ts — the store only makes the
	 *  replacement atomic. */
	rewriteLedgers(next: {
		nodes?: GraphNode[];
		chains?: GraphChain[];
		coverage?: CoverageEntry[];
		checkpoints?: SessionCheckpoint[];
	}): void;
}

/** Separate from graph ledgers and source identity, for future shared views. */
export interface SourceOrganizationStore {
	read(): import("./source-organization.ts").SourceOrganization;
	write(state: import("./source-organization.ts").SourceOrganization): void;
}

// ─── JobStore — background sub-agent jobs (data/jobs) ─────────────────────────

export interface CreateJobInit {
	kind: JobKind;
	chatId: string;
	toolCallId: string;
	/** First activity line (defaults to "starting"). */
	activity?: string;
	/** Host-owned plugin worker linkage, not model-selected routing. */
	plugin?: PluginJobMetadata;
	/** Saved on the job before its worker is spawned. */
	input?: unknown;
}

/** Mergeable fields — identity (id, kind, chatId, toolCallId, createdAt) is immutable. */
export type JobPatch = Partial<Omit<JobRecord, "id" | "kind" | "chatId" | "toolCallId" | "createdAt">>;

export interface JobStore {
	/** Create a running job (keyed by toolCallId for spawn dedup). */
	createJob(init: CreateJobInit): JobRecord;
	getJob(id: string): JobRecord | null;
	/** Merge a patch into the record; null if unknown id. */
	updateJob(id: string, patch: JobPatch): JobRecord | null;
	/** All jobs for a chat, newest activity first. */
	listJobs(chatId: string): JobRecord[];
	/** Every job across all chats, newest activity first (single directory
	 *  scan). Optional for injected test stores; the fs adapter always
	 *  implements it. */
	listAllJobs?(): JobRecord[];
	/** The job fulfilling a given tool part, if any (spawn-hook dedup). */
	findJobByToolCallId(chatId: string, toolCallId: string): JobRecord | null;
	/** Delete every job record for a chat — running or finished (session-
	 *  deletion wave 6). Returns how many files were removed. The deletion
	 *  route refuses while jobs are still running, so by the time this
	 *  fires every record is terminal. */
	deleteJobsForChat(chatId: string): number;
}

// ─── SettingsStore — THE user settings record (settings-storage wave, 2026-09-19) ──

/**
 * The one record for every non-secret product preference (core/settings.ts
 * UserSettings — delta semantics, see that module's doc). The store is
 * replace-whole on the RECORD; per-section scoping is a server-band concern
 * (single process, no stale-client hazard to defend against at this seam).
 * Schema-version lazy migration happens inside readSettings, never in
 * the callers. (The legacy default-settings.json fold died with the chat
 * section — per-session models, owner 2026-09-28.)
 */
export interface SettingsStore {
	/** The sanitized record, or null when none exists yet (first boot). */
	readSettings(): UserSettings | null;
	/** Persist the record (replace-whole). Callers pass a SANITIZED record. */
	writeSettings(settings: UserSettings): void;
}

// ─── ThemeStore — imported custom themes (theme wave, 2026-11-04) ──────────

/**
 * Custom themes as `<id>.json` files under config.THEMES_DIR, one per
 * imported theme (core/themes.ts ThemeFile shape). The store persists
 * what it is given; validation and id choice are the route's concern.
 * Unreadable or invalid files are skipped on list, never thrown.
 */
export interface ThemeStore {
	/** Every valid custom theme on disk, sorted by id. */
	listThemes(): Theme[];
	/** One custom theme, or null when the file is absent or invalid. */
	readTheme(id: string): Theme | null;
	/** Persist a theme file at `<id>.json` (creates the dir). */
	writeTheme(id: string, theme: ThemeFile): void;
	/** Remove `<id>.json`, if present. */
	deleteTheme(id: string): void;
}

// ─── PromptOverrideStore — per-segment system-prompt overrides (2026-09-19) ──

/**
 * User text overriding ONE source prompt segment (the shared base or one
 * numeric fragment), stored at the data-dir seam mirroring the source
 * layout (config.PROMPTS_OVERRIDE_DIR). File presence is NOT the override:
 * the settings record's agent.prompts switch is the explicit on/off, so a
 * user can keep a customized file on disk while running the source default.
 * The segment LIST is always derived from source at runtime — see the
 * adapter (src/store/prompt-overrides.ts) for the loader rules.
 */
export interface PromptOverrideStore {
	/** Every override path currently on disk ("system-prompt.md",
	 *  "teacher/20-teaching.md", ...), POSIX-relative, sorted. */
	listOverrides(): string[];
	/** The override text, or null when the path has no file. */
	readOverride(segmentPath: string): string | null;
	/** Persist override text for a segment path (creates parents). */
	writeOverride(segmentPath: string, text: string): void;
	/** Remove the override file, if present (switches are untouched — an
	 *  on-switch with no file composes the source default, inert). */
	deleteOverride(segmentPath: string): void;
}

// ─── AuthStore — BYOK provider keys (auth-keys wave, 2026-09-19) ────────────

/**
 * The long-standing flat {VAR: value} auth.json map (config.AUTH_FILE) —
 * the same file the Electron app has always hand-edited, now first-class
 * server-managed. Values are opaque strings: shape validation is a
 * server-band concern (core/auth-keys.ts validateKeyShape — the store
 * persists what it is given); env precedence is a server-band concern
 * too (src/server/keys.ts). Unknown vars ride along verbatim.
 */
export interface AuthStore {
	/** The whole map — absent or corrupt file = {} ("no keys yet", the
	 *  documented first-boot state). Never throws. */
	authVars(): Record<string, string>;
	/** Set one VAR (atomic write, mode 0600 always, other vars preserved). */
	setAuthVar(name: string, value: string): void;
	/** Remove one VAR if present (absent = no-op, still a silent success). */
	deleteAuthVar(name: string): void;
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
}

export interface CurriculumConstraintsSnapshot {
	constraints: ScheduleConstraint[];
	patches: SchedulePatch[];
}

export interface CurriculumStore {
	readTerms(): Term[];
	writeTerms(terms: ReadonlyArray<Term>): void;
	readCourses(): CurriculumCoursesSnapshot;
	writeCourses(snapshot: CurriculumCoursesSnapshot): void;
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

