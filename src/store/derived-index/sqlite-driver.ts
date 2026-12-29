/**
 * Level 1 & Level 2 DerivedIndex driver backed by built-in `node:sqlite` (`DatabaseSync`).
 *
 * - Level 1: `node:sqlite` (WAL) + `FTS5` virtual tables (`nodes_fts`, `passages_fts`)
 *   pre-tokenized with `tokenizeMultilingual` + BLOB vector tables.
 * - Level 2: `node:sqlite` (WAL) + BLOB vector tables + pure JS `createBm25Index`
 *   when the runtime's SQLite build lacks `FTS5`.
 *
 * Strictly compatible with Node 24/26 native type-stripping (no `enum`, no
 * constructor parameter properties, explicit `import type`, `.ts` extensions).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { DerivedNodeState } from "../../core/contracts/epistemic.ts";
import type {
	DerivedIndexDriverLevel,
	DerivedIndexRebuildInput,
	DerivedIndexStatus,
	DerivedIndexSyncInput,
	DerivedIndexSyncResult,
	IndexWatermark,
	IndexedNodeRecord,
	IndexedPassageRecord,
	NodeCandidateHit,
	NodeCandidateQuery,
	PassageCandidateHit,
	PassageCandidateQuery,
	VectorTargetRecord,
	VectorUpsertEntry,
} from "../../core/ports.ts";
import { createBm25Index } from "../../core/search/bm25.ts";
import { cosineSimilarity, fuseBm25AndVectorRankings } from "../../core/search/rrf.ts";
import { tokenizeMultilingual } from "../../core/search/tokenize.ts";

/** Bump when mastery-evidence projection rules change so cached node states are invalidated. */
const MASTERY_PROJECTION_VERSION = "2";

/**
 * Bounded storage/contention settings for derived SQLite connections.
 *
 * The derived index is rebuildable from authoritative ledgers. `busyTimeoutMs`
 * lets short lock contention resolve inside the worker without touching the UI
 * event loop; checkpoints never wait (see `checkpointNonBlocking`).
 */
export const DERIVED_INDEX_STORAGE_LIMITS = {
	busyTimeoutMs: 250,
	walAutoCheckpointPages: 1000,
	journalSizeLimitBytes: 4 * 1024 * 1024,
	checkpointWriteThreshold: 256,
} as const;

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

export interface DerivedIndexDriver {
	readonly level: DerivedIndexDriverLevel;
	getStatus(): DerivedIndexStatus;
	syncIncremental(input: DerivedIndexSyncInput): DerivedIndexSyncResult;
	searchNodeCandidates(query: NodeCandidateQuery): NodeCandidateHit[];
	searchPassageCandidates(query: PassageCandidateQuery): PassageCandidateHit[];
	getCachedNodeStates(nodeIds?: ReadonlyArray<string>, courseId?: string): Record<string, DerivedNodeState>;
	upsertNodeStateDelta(states: ReadonlyArray<DerivedNodeState>, courseId?: string): number;
	upsertVectors(entries: ReadonlyArray<VectorUpsertEntry>): number;
	getMissingVectorTargets(
		model: string,
		targetKind?: "node" | "passage",
		limit?: number,
	): VectorTargetRecord[];
	getNodeVectors(nodeIds?: ReadonlyArray<string>): Record<string, Float32Array>;
	rebuildAll(input: DerivedIndexRebuildInput): DerivedIndexStatus;
	close(): void;
}

type SqliteModule = typeof import("node:sqlite");

interface NodeRow {
	id: string;
	name: string;
	statement: string;
	aliases_json: string;
	course_ids_json: string;
	canonical_key: string | null;
	bearer_entity: string | null;
	regime_json: string | null;
	retired: number;
}

interface NodeDbRow extends NodeRow {
	tokens_text: string;
}

interface PassageRow {
	id: string;
	course_id: string;
	source_id: string;
	chat_id: string;
	title: string;
	text: string;
	node_ids_json: string;
	updated_at: string;
}

interface PassageDbRow extends PassageRow {
	tokens_text: string;
}

interface WatermarkDbRow {
	ledger_name: string;
	byte_offset: number;
	line_count: number;
	mtime_ms: number;
	updated_at: string;
}

interface VectorBlobRow {
	id: string;
	dims: number;
	vector: Uint8Array;
}

interface StoredVectorRow extends VectorBlobRow {
	model: string;
	text_hash: string;
}

function buildNodeSearchVariants(node: IndexedNodeRecord): string[] {
	const base = [
		node.name,
		node.statement,
		node.canonicalKey ?? "",
		node.bearerEntity ?? "",
		...(node.regime ?? []),
	]
		.filter((part) => part.length > 0)
		.join(" ");
	const variants = [base];
	for (const alias of node.aliases) {
		const trimmed = alias.trim();
		if (trimmed.length > 0 && trimmed !== node.statement) {
			variants.push(`${node.name} ${trimmed}`);
		}
	}
	return variants;
}

function buildNodeFtsTokens(node: IndexedNodeRecord): string {
	return tokenizeMultilingual(buildNodeSearchVariants(node).join(" ")).join(" ");
}

function buildPassageFtsTokens(passage: IndexedPassageRecord): string {
	const raw = passage.title ? `${passage.title} ${passage.text}` : passage.text;
	return tokenizeMultilingual(raw).join(" ");
}

function toFtsMatchQuery(rawQuery: string): string | null {
	const terms = [...new Set(tokenizeMultilingual(rawQuery))];
	if (terms.length === 0) return null;
	return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
}

function toFloat32Bytes(vec: number[] | Float32Array): { dims: number; bytes: Uint8Array } {
	const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
	return {
		dims: f32.length,
		bytes: new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength),
	};
}

function readFloat32FromBlob(blob: Uint8Array, dims: number): Float32Array {
	const expectedBytes = dims * 4;
	const copy = new Uint8Array(expectedBytes);
	copy.set(blob.subarray(0, expectedBytes));
	return new Float32Array(copy.buffer);
}

function normalizeInto(src: ArrayLike<number>, dst: Float32Array, offset: number): boolean {
	let normSq = 0;
	for (let i = 0; i < src.length; i++) {
		const v = src[i] ?? 0;
		normSq += v * v;
	}
	if (normSq === 0 || !Number.isFinite(normSq)) return false;
	const inv = 1 / Math.sqrt(normSq);
	for (let i = 0; i < src.length; i++) {
		dst[offset + i] = (src[i] ?? 0) * inv;
	}
	return true;
}

function parseJsonArray(raw: string | null): string[] {
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
	} catch {
		return [];
	}
}

function sqlitePrimaryErrorCode(error: unknown): number | null {
	const errcode = (error as { errcode?: unknown } | null)?.errcode;
	if (typeof errcode !== "number" || !Number.isFinite(errcode)) return null;
	return errcode & 0xff;
}

function isSqliteCorruptionError(error: unknown): boolean {
	const code = sqlitePrimaryErrorCode(error);
	return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
}

export function isSqliteContentionError(error: unknown): boolean {
	const code = sqlitePrimaryErrorCode(error);
	return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	return Buffer.compare(
		Buffer.from(a.buffer, a.byteOffset, a.byteLength),
		Buffer.from(b.buffer, b.byteOffset, b.byteLength),
	) === 0;
}

function nodeRowMatches(
	row: NodeDbRow,
	node: IndexedNodeRecord,
	tokens: string,
): boolean {
	return (
		row.name === node.name &&
		row.statement === node.statement &&
		row.aliases_json === JSON.stringify(node.aliases) &&
		row.course_ids_json === JSON.stringify(node.courseIds) &&
		(row.canonical_key ?? null) === (node.canonicalKey ?? null) &&
		(row.bearer_entity ?? null) === (node.bearerEntity ?? null) &&
		row.regime_json === JSON.stringify(node.regime ?? []) &&
		row.retired === (node.retired ? 1 : 0) &&
		row.tokens_text === tokens
	);
}

function passageFieldsMatch(
	row: PassageDbRow,
	passage: IndexedPassageRecord,
	tokens: string,
): boolean {
	const fieldsMatch =
		row.course_id === (passage.courseId ?? "") &&
		row.source_id === (passage.sourceId ?? "") &&
		row.chat_id === (passage.chatId ?? "") &&
		row.title === (passage.title ?? "") &&
		row.text === passage.text &&
		row.node_ids_json === JSON.stringify(passage.nodeIds ?? []) &&
		row.tokens_text === tokens;
	if (!fieldsMatch) return false;
	// An omitted updatedAt used to refresh the internal timestamp on every write.
	// The column is not exposed, so preserving the old timestamp when all
	// searchable fields match avoids redundant WAL writes.
	return passage.updatedAt === undefined || row.updated_at === passage.updatedAt;
}

function watermarkRowMatches(row: WatermarkDbRow, wm: IndexWatermark): boolean {
	return (
		row.byte_offset === wm.byteOffset &&
		row.line_count === wm.lineCount &&
		row.mtime_ms === wm.mtimeMs &&
		row.updated_at === wm.updatedAt
	);
}

/**
 * Only proven corruption may remove derived SQLite files. Transient contention
 * and other open failures leave the database and its WAL untouched.
 */
function removeCorruptSqliteFiles(dbPath: string): void {
	for (const suffix of ["", "-wal", "-shm"]) {
		try {
			fs.rmSync(/* turbopackIgnore: true */ `${dbPath}${suffix}`, { force: true });
		} catch {
			// Ignore unlink issues during corrupt DB cleanup.
		}
	}
}

function probeFts5(db: DatabaseSyncType): boolean {
	try {
		// Probe in the temp database so opening an existing index never takes a
		// write lock on the main database/WAL just to test FTS5 availability.
		db.exec(
			"CREATE VIRTUAL TABLE IF NOT EXISTS temp._dtudy_fts5_probe USING fts5(id UNINDEXED, tokens);" +
				"DROP TABLE IF EXISTS temp._dtudy_fts5_probe;",
		);
		return true;
	} catch {
		return false;
	}
}

/**
 * Repairs FTS tables when a level-2 database is reopened at level 1 (or after
 * an interrupted/older derived schema). Normally counts match and this is
 * read-only. No schema shape is changed.
 */
function ensureFtsIndexConsistency(db: DatabaseSyncType): void {
	const expectedNodes = Number(
		(db.prepare("SELECT COUNT(*) AS cnt FROM nodes WHERE tokens_text <> ''").get() as { cnt: number }).cnt ?? 0,
	);
	const actualNodes = Number(
		(db.prepare("SELECT COUNT(*) AS cnt FROM nodes_fts").get() as { cnt: number }).cnt ?? 0,
	);
	const expectedPassages = Number(
		(
			db
				.prepare("SELECT COUNT(*) AS cnt FROM passages WHERE tokens_text <> ''")
				.get() as { cnt: number }
		).cnt ?? 0,
	);
	const actualPassages = Number(
		(db.prepare("SELECT COUNT(*) AS cnt FROM passages_fts").get() as { cnt: number }).cnt ?? 0,
	);
	if (expectedNodes === actualNodes && expectedPassages === actualPassages) return;

	db.exec("BEGIN IMMEDIATE");
	try {
		db.exec(
			"DELETE FROM nodes_fts; DELETE FROM passages_fts;" +
				"INSERT INTO nodes_fts (id, tokens) SELECT id, tokens_text FROM nodes WHERE tokens_text <> '';" +
				"INSERT INTO passages_fts (id, course_id, tokens) SELECT id, course_id, tokens_text FROM passages WHERE tokens_text <> '';",
		);
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// Ignore rollback failure.
		}
		throw error;
	}
}

function ensureMasteryProjectionVersion(db: DatabaseSyncType): void {
	const row = db
		.prepare("SELECT value FROM index_meta WHERE key = ?")
		.get("mastery_projection_version") as { value?: string } | undefined;
	if (row?.value === MASTERY_PROJECTION_VERSION) return;
	db.exec("BEGIN IMMEDIATE");
	try {
		db.exec("DELETE FROM derived_node_states; DELETE FROM derived_course_node_states;");
		db.prepare(
			"INSERT INTO index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		).run("mastery_projection_version", MASTERY_PROJECTION_VERSION);
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// Ignore rollback failure.
		}
		throw error;
	}
}

function initSchema(db: DatabaseSyncType, withFts5: boolean): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS nodes (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			statement TEXT NOT NULL,
			aliases_json TEXT NOT NULL,
			course_ids_json TEXT NOT NULL,
			canonical_key TEXT,
			bearer_entity TEXT,
			regime_json TEXT,
			retired INTEGER NOT NULL DEFAULT 0,
			tokens_text TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS passages (
			id TEXT PRIMARY KEY,
			course_id TEXT NOT NULL DEFAULT '',
			source_id TEXT NOT NULL DEFAULT '',
			chat_id TEXT NOT NULL DEFAULT '',
			title TEXT NOT NULL DEFAULT '',
			text TEXT NOT NULL,
			node_ids_json TEXT NOT NULL DEFAULT '[]',
			updated_at TEXT NOT NULL DEFAULT '',
			tokens_text TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_passages_course ON passages(course_id);
		CREATE TABLE IF NOT EXISTS node_vectors (
			id TEXT PRIMARY KEY,
			model TEXT NOT NULL,
			dims INTEGER NOT NULL,
			text_hash TEXT NOT NULL DEFAULT '',
			vector BLOB NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS passage_vectors (
			id TEXT PRIMARY KEY,
			model TEXT NOT NULL,
			dims INTEGER NOT NULL,
			text_hash TEXT NOT NULL DEFAULT '',
			vector BLOB NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS derived_node_states (
			node_id TEXT PRIMARY KEY,
			state_json TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS derived_course_node_states (
			course_id TEXT NOT NULL,
			node_id TEXT NOT NULL,
			state_json TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (course_id, node_id)
		);
		CREATE TABLE IF NOT EXISTS watermarks (
			ledger_name TEXT PRIMARY KEY,
			byte_offset INTEGER NOT NULL,
			line_count INTEGER NOT NULL,
			mtime_ms REAL NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS index_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
	`);

	if (withFts5) {
		db.exec(`
			CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
				id UNINDEXED,
				tokens
			);
			CREATE VIRTUAL TABLE IF NOT EXISTS passages_fts USING fts5(
				id UNINDEXED,
				course_id UNINDEXED,
				tokens
			);
		`);
	}
}

export async function loadNodeSqlite(): Promise<SqliteModule | null> {
	try {
		return await import("node:sqlite");
	} catch {
		return null;
	}
}

export function createSqliteDriver(
	sqliteMod: SqliteModule,
	dbPath: string,
	options: { forceLevel?: 1 | 2 } = {},
): DerivedIndexDriver {
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });

	const openAndPrepare = (): { db: DatabaseSyncType; level: 1 | 2 } => {
		let instance: DatabaseSyncType | null = null;
		try {
			const limits = DERIVED_INDEX_STORAGE_LIMITS;
			instance = new sqliteMod.DatabaseSync(dbPath, { timeout: limits.busyTimeoutMs });
			instance.exec(
				`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;` +
					`PRAGMA journal_size_limit=${limits.journalSizeLimitBytes};` +
					`PRAGMA wal_autocheckpoint=${limits.walAutoCheckpointPages};`,
			);
			const hasFts5 = options.forceLevel === 2 ? false : probeFts5(instance);
			const driverLevel: 1 | 2 = hasFts5 ? 1 : 2;
			initSchema(instance, driverLevel === 1);
			ensureMasteryProjectionVersion(instance);
			if (driverLevel === 1) ensureFtsIndexConsistency(instance);
			// Quick sanity query to detect truncated or corrupt existing database files.
			instance.prepare("SELECT COUNT(*) AS cnt FROM watermarks").get();
			return { db: instance, level: driverLevel };
		} catch (error) {
			if (instance) {
				try {
					instance.close();
				} catch {
					// Ignore close failure while propagating the original error.
				}
			}
			throw error;
		}
	};

	let opened: { db: DatabaseSyncType; level: 1 | 2 };
	try {
		opened = openAndPrepare();
	} catch (error) {
		if (!isSqliteCorruptionError(error)) throw error;
		removeCorruptSqliteFiles(dbPath);
		opened = openAndPrepare();
	}

	const db = opened.db;
	const level = opened.level;

	// Contiguous flat pre-normalized Float32Array buffer for node_vectors.
	let nodeVecIds: string[] = [];
	let nodeVecCourseIds: string[][] = [];
	let nodeVecRetired: Uint8Array = new Uint8Array(0);
	let nodeVecDims = 0;
	let nodeVecBuffer = new Float32Array(0);
	let nodeVecDirty = true;

	// Level 2 lazy in-memory BM25 indexes (never hold passage vectors).
	let bm25NodesDirty = true;
	let cachedNodesList: IndexedNodeRecord[] = [];
	let nodeBm25Index: ReturnType<typeof createBm25Index<IndexedNodeRecord>> | null = null;

	let bm25PassagesDirty = true;
	let cachedPassagesList: IndexedPassageRecord[] = [];
	const passageBm25ByCourse = new Map<string, ReturnType<typeof createBm25Index<IndexedPassageRecord>>>();

	function ensureNodeVectorBuffer(): void {
		if (!nodeVecDirty) return;

		const nodeMetaRows = db
			.prepare("SELECT id, course_ids_json, retired FROM nodes")
			.all() as Array<{ id: string; course_ids_json: string; retired: number }>;
		const metaMap = new Map<string, { courseIds: string[]; retired: boolean }>();
		for (const row of nodeMetaRows) {
			metaMap.set(row.id, {
				courseIds: parseJsonArray(row.course_ids_json),
				retired: row.retired === 1,
			});
		}

		const vecRows = db
			.prepare("SELECT id, dims, vector FROM node_vectors ORDER BY id ASC")
			.all() as unknown as VectorBlobRow[];

		const validRows: Array<{ id: string; f32: Float32Array; courseIds: string[]; retired: boolean }> = [];
		let dims = 0;
		for (const row of vecRows) {
			if (row.dims <= 0 || row.vector.byteLength < row.dims * 4) continue;
			if (dims === 0) dims = row.dims;
			if (row.dims !== dims) continue;
			const meta = metaMap.get(row.id);
			validRows.push({
				id: row.id,
				f32: readFloat32FromBlob(row.vector, dims),
				courseIds: meta?.courseIds ?? [],
				retired: meta?.retired ?? false,
			});
		}

		const nextIds: string[] = [];
		const nextCourses: string[][] = [];
		const nextRetired = new Uint8Array(validRows.length);
		const buffer = new Float32Array(validRows.length * dims);
		let writeCount = 0;

		for (const item of validRows) {
			if (!normalizeInto(item.f32, buffer, writeCount * dims)) continue;
			nextIds.push(item.id);
			nextCourses.push(item.courseIds);
			nextRetired[writeCount] = item.retired ? 1 : 0;
			writeCount += 1;
		}

		nodeVecIds = nextIds;
		nodeVecCourseIds = nextCourses;
		nodeVecRetired = nextRetired.subarray(0, writeCount);
		nodeVecDims = dims;
		nodeVecBuffer = buffer.subarray(0, writeCount * dims);
		nodeVecDirty = false;
	}

	function ensureLevel2NodeBm25(): ReturnType<typeof createBm25Index<IndexedNodeRecord>> {
		if (!bm25NodesDirty && nodeBm25Index) return nodeBm25Index;
		const rows = db
			.prepare(
				"SELECT id, name, statement, aliases_json, course_ids_json, canonical_key, bearer_entity, regime_json, retired FROM nodes",
			)
			.all() as unknown as NodeRow[];
		cachedNodesList = rows.map((row) => ({
			id: row.id,
			name: row.name,
			statement: row.statement,
			aliases: parseJsonArray(row.aliases_json),
			courseIds: parseJsonArray(row.course_ids_json),
			canonicalKey: row.canonical_key ?? undefined,
			bearerEntity: row.bearer_entity ?? undefined,
			regime: parseJsonArray(row.regime_json),
			retired: row.retired === 1,
		}));
		nodeBm25Index = createBm25Index(cachedNodesList, buildNodeSearchVariants);
		bm25NodesDirty = false;
		return nodeBm25Index;
	}

	function ensureLevel2PassagesLoaded(): void {
		if (!bm25PassagesDirty) return;
		const rows = db
			.prepare(
				"SELECT id, course_id, source_id, chat_id, title, text, node_ids_json, updated_at FROM passages",
			)
			.all() as unknown as PassageRow[];
		cachedPassagesList = rows.map((row) => ({
			id: row.id,
			courseId: row.course_id || undefined,
			sourceId: row.source_id || undefined,
			chatId: row.chat_id || undefined,
			title: row.title || undefined,
			text: row.text,
			nodeIds: parseJsonArray(row.node_ids_json),
			updatedAt: row.updated_at || undefined,
		}));
		passageBm25ByCourse.clear();
		bm25PassagesDirty = false;
	}

	function getLevel2PassageBm25(
		courseId?: string,
	): ReturnType<typeof createBm25Index<IndexedPassageRecord>> {
		ensureLevel2PassagesLoaded();
		const key = courseId ?? "__all__";
		const existing = passageBm25ByCourse.get(key);
		if (existing) return existing;
		const filtered = courseId
			? cachedPassagesList.filter((item) => item.courseId === courseId)
			: cachedPassagesList;
		const built = createBm25Index(filtered, (p) => (p.title ? `${p.title} ${p.text}` : p.text));
		passageBm25ByCourse.set(key, built);
		return built;
	}

	function walFileSize(): number {
		try {
			return fs.statSync(/* turbopackIgnore: true */ `${dbPath}-wal`).size;
		} catch {
			return 0;
		}
	}

	/**
	 * Checkpoint without waiting for readers/writers. A TRUNCATE checkpoint with
	 * busy_timeout=0 either reclaims the WAL immediately or returns busy at once;
	 * it never adds a blocking wait. `journal_size_limit` bounds later checkpoints.
	 */
	function checkpointNonBlocking(): void {
		const limits = DERIVED_INDEX_STORAGE_LIMITS;
		try {
			db.exec("PRAGMA busy_timeout = 0");
			try {
				db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
			} finally {
				db.exec(`PRAGMA busy_timeout = ${limits.busyTimeoutMs}`);
			}
		} catch {
			// Contention or transient checkpoint errors are non-fatal; the WAL is
			// still durable and a later checkpoint/write will retry/reclaim it.
		}
	}

	function maybeCheckpoint(force: boolean, writes: number): void {
		const limits = DERIVED_INDEX_STORAGE_LIMITS;
		if (!force) {
			if (writes === 0) return;
			if (
				writes < limits.checkpointWriteThreshold &&
				walFileSize() <= limits.journalSizeLimitBytes
			) {
				return;
			}
		}
		checkpointNonBlocking();
	}

	function upsertNodesAndPassagesTx(input: DerivedIndexSyncInput): DerivedIndexSyncResult {
		let nodesIndexed = 0;
		let passagesIndexed = 0;
		let statesUpdated = 0;
		let writes = 0;
		let nodesChanged = false;
		let passagesChanged = false;

		const upsertNodeStmt = db.prepare(`
			INSERT INTO nodes (id, name, statement, aliases_json, course_ids_json, canonical_key, bearer_entity, regime_json, retired, tokens_text)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				name = excluded.name,
				statement = excluded.statement,
				aliases_json = excluded.aliases_json,
				course_ids_json = excluded.course_ids_json,
				canonical_key = excluded.canonical_key,
				bearer_entity = excluded.bearer_entity,
				regime_json = excluded.regime_json,
				retired = excluded.retired,
				tokens_text = excluded.tokens_text
		`);

		const deleteNodeFtsStmt = level === 1 ? db.prepare("DELETE FROM nodes_fts WHERE id = ?") : null;
		const insertNodeFtsStmt =
			level === 1 ? db.prepare("INSERT INTO nodes_fts (id, tokens) VALUES (?, ?)") : null;

		const upsertPassageStmt = db.prepare(`
			INSERT INTO passages (id, course_id, source_id, chat_id, title, text, node_ids_json, updated_at, tokens_text)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				course_id = excluded.course_id,
				source_id = excluded.source_id,
				chat_id = excluded.chat_id,
				title = excluded.title,
				text = excluded.text,
				node_ids_json = excluded.node_ids_json,
				updated_at = excluded.updated_at,
				tokens_text = excluded.tokens_text
		`);

		const deletePassageFtsStmt =
			level === 1 ? db.prepare("DELETE FROM passages_fts WHERE id = ?") : null;
		const insertPassageFtsStmt =
			level === 1
				? db.prepare("INSERT INTO passages_fts (id, course_id, tokens) VALUES (?, ?, ?)")
				: null;

		const upsertStateStmt = db.prepare(`
			INSERT INTO derived_node_states (node_id, state_json, updated_at)
			VALUES (?, ?, ?)
			ON CONFLICT(node_id) DO UPDATE SET
				state_json = excluded.state_json,
				updated_at = excluded.updated_at
		`);

		const upsertWatermarkStmt = db.prepare(`
			INSERT INTO watermarks (ledger_name, byte_offset, line_count, mtime_ms, updated_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(ledger_name) DO UPDATE SET
				byte_offset = excluded.byte_offset,
				line_count = excluded.line_count,
				mtime_ms = excluded.mtime_ms,
				updated_at = excluded.updated_at
		`);

		const retireNodeStmt = db.prepare("UPDATE nodes SET retired = 1 WHERE id = ?");
		const selectNodeStmt = db.prepare(`
			SELECT id, name, statement, aliases_json, course_ids_json, canonical_key,
				bearer_entity, regime_json, retired, tokens_text
			FROM nodes WHERE id = ?
		`);
		const selectPassageStmt = db.prepare(`
			SELECT id, course_id, source_id, chat_id, title, text, node_ids_json, updated_at, tokens_text
			FROM passages WHERE id = ?
		`);
		const selectStateStmt = db.prepare("SELECT state_json FROM derived_node_states WHERE node_id = ?");
		const selectWatermarkStmt = db.prepare(`
			SELECT ledger_name, byte_offset, line_count, mtime_ms, updated_at
			FROM watermarks WHERE ledger_name = ?
		`);
		const selectRetiredStmt = db.prepare("SELECT retired FROM nodes WHERE id = ?");

		const nowIso = new Date().toISOString();
		db.exec("BEGIN IMMEDIATE");
		try {
			if (input.nodes && input.nodes.length > 0) {
				for (const node of input.nodes) {
					const tokens = buildNodeFtsTokens(node);
					const existing = selectNodeStmt.get(node.id) as unknown as NodeDbRow | undefined;
					if (!existing || !nodeRowMatches(existing, node, tokens)) {
						upsertNodeStmt.run(
							node.id,
							node.name,
							node.statement,
							JSON.stringify(node.aliases),
							JSON.stringify(node.courseIds),
							node.canonicalKey ?? null,
							node.bearerEntity ?? null,
							JSON.stringify(node.regime ?? []),
							node.retired ? 1 : 0,
							tokens,
						);
						if (deleteNodeFtsStmt && insertNodeFtsStmt) {
							if (!existing || existing.tokens_text !== tokens) {
								if (existing) deleteNodeFtsStmt.run(node.id);
								if (tokens.length > 0) insertNodeFtsStmt.run(node.id, tokens);
							}
						}
						writes += 1;
						nodesChanged = true;
					}
					nodesIndexed += 1;
				}
			}

			if (input.retiredNodeIds && input.retiredNodeIds.length > 0) {
				for (const retiredId of input.retiredNodeIds) {
					const existing = selectRetiredStmt.get(retiredId) as { retired: number } | undefined;
					if (existing && existing.retired !== 1) {
						retireNodeStmt.run(retiredId);
						writes += 1;
						nodesChanged = true;
					}
				}
			}

			if (input.passages && input.passages.length > 0) {
				for (const passage of input.passages) {
					const tokens = buildPassageFtsTokens(passage);
					const existing = selectPassageStmt.get(passage.id) as unknown as PassageDbRow | undefined;
					if (!existing || !passageFieldsMatch(existing, passage, tokens)) {
						upsertPassageStmt.run(
							passage.id,
							passage.courseId ?? "",
							passage.sourceId ?? "",
							passage.chatId ?? "",
							passage.title ?? "",
							passage.text,
							JSON.stringify(passage.nodeIds ?? []),
							passage.updatedAt ?? nowIso,
							tokens,
						);
						if (deletePassageFtsStmt && insertPassageFtsStmt) {
							if (!existing || existing.tokens_text !== tokens) {
								if (existing) deletePassageFtsStmt.run(passage.id);
								if (tokens.length > 0) {
									insertPassageFtsStmt.run(passage.id, passage.courseId ?? "", tokens);
								}
							}
						}
						writes += 1;
						passagesChanged = true;
					}
					passagesIndexed += 1;
				}
			}

			if (input.nodeStates && input.nodeStates.length > 0) {
				for (const state of input.nodeStates) {
					const json = JSON.stringify(state);
					const existing = selectStateStmt.get(state.nodeId) as { state_json: string } | undefined;
					if (existing?.state_json !== json) {
						upsertStateStmt.run(state.nodeId, json, nowIso);
						writes += 1;
					}
					statesUpdated += 1;
				}
			}

			if (input.watermarks && input.watermarks.length > 0) {
				for (const wm of input.watermarks) {
					const existing = selectWatermarkStmt.get(wm.ledgerName) as unknown as
						| WatermarkDbRow
						| undefined;
					if (!existing || !watermarkRowMatches(existing, wm)) {
						upsertWatermarkStmt.run(
							wm.ledgerName,
							wm.byteOffset,
							wm.lineCount,
							wm.mtimeMs,
							wm.updatedAt,
						);
						writes += 1;
					}
				}
			}

			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// Ignore rollback failure if already rolled back.
			}
			throw error;
		}

		if (nodesChanged) {
			bm25NodesDirty = true;
			nodeVecDirty = true;
		}
		if (passagesChanged) bm25PassagesDirty = true;
		maybeCheckpoint(false, writes);
		return { nodesIndexed, passagesIndexed, statesUpdated };
	}

	interface DesiredVector {
		model: string;
		dims: number;
		textHash: string;
		bytes: Uint8Array;
	}

	/**
	 * Reconciles a full nightly rebuild with the current SQLite contents instead
	 * of deleting and reinserting every row. Unchanged nodes, passages, FTS rows,
	 * states, watermarks and vectors cause no WAL frames; stale rows are deleted
	 * and changed rows are upserted atomically. Returns the number of mutations.
	 */
	function reconcileRebuild(input: DerivedIndexRebuildInput): number {
		const nowIso = new Date().toISOString();
		const desiredNodes = new Map<string, IndexedNodeRecord>();
		for (const node of input.nodes ?? []) {
			desiredNodes.set(node.id, node);
		}
		for (const retiredId of input.retiredNodeIds ?? []) {
			const existing = desiredNodes.get(retiredId);
			if (existing) desiredNodes.set(retiredId, { ...existing, retired: true });
		}
		const desiredPassages = new Map<string, IndexedPassageRecord>();
		for (const passage of input.passages ?? []) {
			desiredPassages.set(passage.id, passage);
		}
		const desiredStates = new Map<string, DerivedNodeState>();
		for (const state of input.nodeStates ?? []) {
			desiredStates.set(state.nodeId, state);
		}
		const desiredWatermarks = new Map<string, IndexWatermark>();
		for (const wm of input.watermarks ?? []) {
			desiredWatermarks.set(wm.ledgerName, wm);
		}
		const preserveExistingVectors = input.vectors === undefined;
		const desiredNodeVectors = new Map<string, DesiredVector>();
		const desiredPassageVectors = new Map<string, DesiredVector>();
		for (const entry of input.vectors ?? []) {
			const { dims, bytes } = toFloat32Bytes(entry.vector);
			if (dims === 0) continue;
			const desired: DesiredVector = {
				model: entry.model,
				dims,
				textHash: entry.textHash ?? "",
				bytes,
			};
			if (entry.targetKind === "node") {
				desiredNodeVectors.set(entry.id, desired);
			} else {
				desiredPassageVectors.set(entry.id, desired);
			}
		}

		let writes = 0;
		let nodesChanged = false;
		let passagesChanged = false;
		let nodeVectorsChanged = false;

		db.exec("BEGIN IMMEDIATE");
		try {
			const upsertNodeStmt = db.prepare(`
				INSERT INTO nodes (id, name, statement, aliases_json, course_ids_json, canonical_key, bearer_entity, regime_json, retired, tokens_text)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					name = excluded.name,
					statement = excluded.statement,
					aliases_json = excluded.aliases_json,
					course_ids_json = excluded.course_ids_json,
					canonical_key = excluded.canonical_key,
					bearer_entity = excluded.bearer_entity,
					regime_json = excluded.regime_json,
					retired = excluded.retired,
					tokens_text = excluded.tokens_text
			`);
			const deleteNodeStmt = db.prepare("DELETE FROM nodes WHERE id = ?");
			const deleteNodeFtsStmt = level === 1 ? db.prepare("DELETE FROM nodes_fts WHERE id = ?") : null;
			const insertNodeFtsStmt =
				level === 1 ? db.prepare("INSERT INTO nodes_fts (id, tokens) VALUES (?, ?)") : null;

			const upsertPassageStmt = db.prepare(`
				INSERT INTO passages (id, course_id, source_id, chat_id, title, text, node_ids_json, updated_at, tokens_text)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					course_id = excluded.course_id,
					source_id = excluded.source_id,
					chat_id = excluded.chat_id,
					title = excluded.title,
					text = excluded.text,
					node_ids_json = excluded.node_ids_json,
					updated_at = excluded.updated_at,
					tokens_text = excluded.tokens_text
			`);
			const deletePassageStmt = db.prepare("DELETE FROM passages WHERE id = ?");
			const deletePassageFtsStmt =
				level === 1 ? db.prepare("DELETE FROM passages_fts WHERE id = ?") : null;
			const insertPassageFtsStmt =
				level === 1
					? db.prepare("INSERT INTO passages_fts (id, course_id, tokens) VALUES (?, ?, ?)")
					: null;

			const upsertStateStmt = db.prepare(`
				INSERT INTO derived_node_states (node_id, state_json, updated_at)
				VALUES (?, ?, ?)
				ON CONFLICT(node_id) DO UPDATE SET
					state_json = excluded.state_json,
					updated_at = excluded.updated_at
			`);
			const deleteStateStmt = db.prepare("DELETE FROM derived_node_states WHERE node_id = ?");

			const upsertWatermarkStmt = db.prepare(`
				INSERT INTO watermarks (ledger_name, byte_offset, line_count, mtime_ms, updated_at)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(ledger_name) DO UPDATE SET
					byte_offset = excluded.byte_offset,
					line_count = excluded.line_count,
					mtime_ms = excluded.mtime_ms,
					updated_at = excluded.updated_at
			`);
			const deleteWatermarkStmt = db.prepare("DELETE FROM watermarks WHERE ledger_name = ?");

			const upsertNodeVecStmt = db.prepare(`
				INSERT INTO node_vectors (id, model, dims, text_hash, vector, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					model = excluded.model,
					dims = excluded.dims,
					text_hash = excluded.text_hash,
					vector = excluded.vector,
					updated_at = excluded.updated_at
			`);
			const deleteNodeVecStmt = db.prepare("DELETE FROM node_vectors WHERE id = ?");
			const upsertPassageVecStmt = db.prepare(`
				INSERT INTO passage_vectors (id, model, dims, text_hash, vector, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					model = excluded.model,
					dims = excluded.dims,
					text_hash = excluded.text_hash,
					vector = excluded.vector,
					updated_at = excluded.updated_at
			`);
			const deletePassageVecStmt = db.prepare("DELETE FROM passage_vectors WHERE id = ?");

			const existingNodes = new Map<string, NodeDbRow>();
			for (const row of db
				.prepare(
					"SELECT id, name, statement, aliases_json, course_ids_json, canonical_key, bearer_entity, regime_json, retired, tokens_text FROM nodes",
				)
				.all() as unknown as NodeDbRow[]) {
				existingNodes.set(row.id, row);
			}
			const existingNodeFts = new Map<string, string>();
			if (level === 1) {
				for (const row of db
					.prepare("SELECT id, tokens FROM nodes_fts")
					.all() as Array<{ id: string; tokens: string }>) {
					existingNodeFts.set(row.id, row.tokens ?? "");
				}
			}

			for (const [id, node] of desiredNodes) {
				const tokens = buildNodeFtsTokens(node);
				const existing = existingNodes.get(id);
				if (!existing || !nodeRowMatches(existing, node, tokens)) {
					upsertNodeStmt.run(
						node.id,
						node.name,
						node.statement,
						JSON.stringify(node.aliases),
						JSON.stringify(node.courseIds),
						node.canonicalKey ?? null,
						node.bearerEntity ?? null,
						JSON.stringify(node.regime ?? []),
						node.retired ? 1 : 0,
						tokens,
					);
					writes += 1;
					nodesChanged = true;
				}
				if (deleteNodeFtsStmt && insertNodeFtsStmt) {
					const desiredTokens = tokens.length > 0 ? tokens : null;
					const existingTokens = existingNodeFts.get(id) ?? null;
					if (existingTokens !== desiredTokens) {
						deleteNodeFtsStmt.run(id);
						if (desiredTokens !== null) insertNodeFtsStmt.run(id, desiredTokens);
						writes += 1;
					}
				}
			}
			for (const [id] of existingNodes) {
				if (desiredNodes.has(id)) continue;
				deleteNodeStmt.run(id);
				if (deleteNodeFtsStmt && existingNodeFts.has(id)) deleteNodeFtsStmt.run(id);
				writes += 1;
				nodesChanged = true;
			}
			if (deleteNodeFtsStmt) {
				for (const id of existingNodeFts.keys()) {
					if (desiredNodes.has(id) || existingNodes.has(id)) continue;
					deleteNodeFtsStmt.run(id);
					writes += 1;
				}
			}

			const existingPassages = new Map<string, PassageDbRow>();
			for (const row of db
				.prepare(
					"SELECT id, course_id, source_id, chat_id, title, text, node_ids_json, updated_at, tokens_text FROM passages",
				)
				.all() as unknown as PassageDbRow[]) {
				existingPassages.set(row.id, row);
			}
			const existingPassageFts = new Map<string, { courseId: string; tokens: string }>();
			if (level === 1) {
				for (const row of db
					.prepare("SELECT id, course_id, tokens FROM passages_fts")
					.all() as Array<{ id: string; course_id: string; tokens: string }>) {
					existingPassageFts.set(row.id, {
						courseId: row.course_id ?? "",
						tokens: row.tokens ?? "",
					});
				}
			}

			for (const [id, passage] of desiredPassages) {
				const tokens = buildPassageFtsTokens(passage);
				const existing = existingPassages.get(id);
				if (!existing || !passageFieldsMatch(existing, passage, tokens)) {
					upsertPassageStmt.run(
						passage.id,
						passage.courseId ?? "",
						passage.sourceId ?? "",
						passage.chatId ?? "",
						passage.title ?? "",
						passage.text,
						JSON.stringify(passage.nodeIds ?? []),
						passage.updatedAt ?? nowIso,
						tokens,
					);
					writes += 1;
					passagesChanged = true;
				}
				if (deletePassageFtsStmt && insertPassageFtsStmt) {
					const desiredCourse = passage.courseId ?? "";
					const desiredExists = tokens.length > 0;
					const existingFts = existingPassageFts.get(id);
					const matches =
						!desiredExists
							? existingFts === undefined
							: existingFts !== undefined &&
								existingFts.tokens === tokens &&
								existingFts.courseId === desiredCourse;
					if (!matches) {
						if (existingFts !== undefined) deletePassageFtsStmt.run(id);
						if (desiredExists) {
							insertPassageFtsStmt.run(id, desiredCourse, tokens);
						}
						writes += 1;
					}
				}
			}
			for (const [id] of existingPassages) {
				if (desiredPassages.has(id)) continue;
				deletePassageStmt.run(id);
				if (deletePassageFtsStmt && existingPassageFts.has(id)) deletePassageFtsStmt.run(id);
				writes += 1;
				passagesChanged = true;
			}
			if (deletePassageFtsStmt) {
				for (const id of existingPassageFts.keys()) {
					if (desiredPassages.has(id) || existingPassages.has(id)) continue;
					deletePassageFtsStmt.run(id);
					writes += 1;
				}
			}

			const existingStates = new Map<string, string>();
			for (const row of db
				.prepare("SELECT node_id, state_json FROM derived_node_states")
				.all() as Array<{ node_id: string; state_json: string }>) {
				existingStates.set(row.node_id, row.state_json);
			}
			for (const [nodeId, state] of desiredStates) {
				const json = JSON.stringify(state);
				if (existingStates.get(nodeId) === json) continue;
				upsertStateStmt.run(nodeId, json, nowIso);
				writes += 1;
			}
			for (const nodeId of existingStates.keys()) {
				if (desiredStates.has(nodeId)) continue;
				deleteStateStmt.run(nodeId);
				writes += 1;
			}
			const courseStateCount = Number(
				(
					db.prepare("SELECT COUNT(*) AS cnt FROM derived_course_node_states").get() as {
						cnt: number;
					}
				).cnt ?? 0,
			);
			if (courseStateCount > 0) {
				db.exec("DELETE FROM derived_course_node_states;");
				writes += courseStateCount;
			}

			const existingWatermarks = new Map<string, WatermarkDbRow>();
			for (const row of db
				.prepare("SELECT ledger_name, byte_offset, line_count, mtime_ms, updated_at FROM watermarks")
				.all() as unknown as WatermarkDbRow[]) {
				existingWatermarks.set(row.ledger_name, row);
			}
			for (const [ledgerName, wm] of desiredWatermarks) {
				const existing = existingWatermarks.get(ledgerName);
				if (existing && watermarkRowMatches(existing, wm)) continue;
				upsertWatermarkStmt.run(
					wm.ledgerName,
					wm.byteOffset,
					wm.lineCount,
					wm.mtimeMs,
					wm.updatedAt,
				);
				writes += 1;
			}
			for (const ledgerName of existingWatermarks.keys()) {
				if (desiredWatermarks.has(ledgerName)) continue;
				deleteWatermarkStmt.run(ledgerName);
				writes += 1;
			}

			const existingNodeVectors = new Map<string, StoredVectorRow>();
			for (const row of db
				.prepare("SELECT id, model, dims, text_hash, vector FROM node_vectors")
				.all() as unknown as StoredVectorRow[]) {
				existingNodeVectors.set(row.id, row);
			}
			if (preserveExistingVectors) {
				for (const id of existingNodeVectors.keys()) {
					if (desiredNodes.has(id)) continue;
					deleteNodeVecStmt.run(id);
					writes += 1;
					nodeVectorsChanged = true;
				}
			} else {
				for (const [id, desired] of desiredNodeVectors) {
					const existing = existingNodeVectors.get(id);
					if (
						existing &&
						existing.model === desired.model &&
						existing.dims === desired.dims &&
						existing.text_hash === desired.textHash &&
						bytesEqual(existing.vector, desired.bytes)
					) {
						continue;
					}
					upsertNodeVecStmt.run(
						id,
						desired.model,
						desired.dims,
						desired.textHash,
						desired.bytes,
						nowIso,
					);
					writes += 1;
					nodeVectorsChanged = true;
				}
				for (const id of existingNodeVectors.keys()) {
					if (desiredNodeVectors.has(id)) continue;
					deleteNodeVecStmt.run(id);
					writes += 1;
					nodeVectorsChanged = true;
				}
			}

			const existingPassageVectors = new Map<string, StoredVectorRow>();
			for (const row of db
				.prepare("SELECT id, model, dims, text_hash, vector FROM passage_vectors")
				.all() as unknown as StoredVectorRow[]) {
				existingPassageVectors.set(row.id, row);
			}
			if (preserveExistingVectors) {
				for (const id of existingPassageVectors.keys()) {
					if (desiredPassages.has(id)) continue;
					deletePassageVecStmt.run(id);
					writes += 1;
				}
			} else {
				for (const [id, desired] of desiredPassageVectors) {
					const existing = existingPassageVectors.get(id);
					if (
						existing &&
						existing.model === desired.model &&
						existing.dims === desired.dims &&
						existing.text_hash === desired.textHash &&
						bytesEqual(existing.vector, desired.bytes)
					) {
						continue;
					}
					upsertPassageVecStmt.run(
						id,
						desired.model,
						desired.dims,
						desired.textHash,
						desired.bytes,
						nowIso,
					);
					writes += 1;
				}
				for (const id of existingPassageVectors.keys()) {
					if (desiredPassageVectors.has(id)) continue;
					deletePassageVecStmt.run(id);
					writes += 1;
				}
			}

			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// Ignore rollback failure.
			}
			throw error;
		}

		if (nodesChanged) {
			bm25NodesDirty = true;
			nodeVecDirty = true;
		}
		if (passagesChanged) bm25PassagesDirty = true;
		if (nodeVectorsChanged) nodeVecDirty = true;
		return writes;
	}

	const driver: DerivedIndexDriver = {
		level,

		getStatus(): DerivedIndexStatus {
			const nodeCount = Number(
				(db.prepare("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number }).cnt ?? 0,
			);
			const passageCount = Number(
				(db.prepare("SELECT COUNT(*) AS cnt FROM passages").get() as { cnt: number }).cnt ?? 0,
			);
			const nodeVectorCount = Number(
				(db.prepare("SELECT COUNT(*) AS cnt FROM node_vectors").get() as { cnt: number }).cnt ?? 0,
			);
			const passageVectorCount = Number(
				(db.prepare("SELECT COUNT(*) AS cnt FROM passage_vectors").get() as { cnt: number })
					.cnt ?? 0,
			);
			const wmRows = db
				.prepare("SELECT ledger_name, byte_offset, line_count, mtime_ms, updated_at FROM watermarks")
				.all() as Array<{
				ledger_name: string;
				byte_offset: number;
				line_count: number;
				mtime_ms: number;
				updated_at: string;
			}>;
			const watermarks: Record<string, IndexWatermark> = {};
			for (const row of wmRows) {
				watermarks[row.ledger_name] = {
					ledgerName: row.ledger_name,
					byteOffset: Number(row.byte_offset),
					lineCount: Number(row.line_count),
					mtimeMs: Number(row.mtime_ms),
					updatedAt: row.updated_at,
				};
			}
			return {
				level,
				ready: true,
				nodeCount,
				passageCount,
				nodeVectorCount,
				passageVectorCount,
				watermarks,
			};
		},

		syncIncremental(input: DerivedIndexSyncInput): DerivedIndexSyncResult {
			return upsertNodesAndPassagesTx(input);
		},

		searchNodeCandidates(query: NodeCandidateQuery): NodeCandidateHit[] {
			const limit = Math.max(1, query.limit ?? 20);
			const includeRetired = query.includeRetired === true;
			const courseId = query.courseId;

			// Stage 1: lexical retrieval (Level 1 FTS5 or Level 2 JS BM25).
			const lexicalHits: Array<{ id: string; score: number }> = [];
			const ftsQuery = toFtsMatchQuery(query.query);
			if (ftsQuery !== null) {
				if (level === 1) {
					const fetchLimit = courseId ? Math.max(limit * 10, 200) : Math.max(limit * 2, 50);
					const rows = db
						.prepare(
							`
							SELECT nodes.id AS id, nodes.course_ids_json AS course_ids_json, -bm25(nodes_fts) AS score
							FROM nodes_fts
							JOIN nodes ON nodes.id = nodes_fts.id
							WHERE nodes_fts MATCH ? AND (? = 1 OR nodes.retired = 0)
							ORDER BY score DESC, nodes.id ASC
							LIMIT ?
						`,
						)
						.all(ftsQuery, includeRetired ? 1 : 0, fetchLimit) as Array<{
						id: string;
						course_ids_json: string;
						score: number;
					}>;
					for (const row of rows) {
						if (courseId) {
							const courseIds = parseJsonArray(row.course_ids_json);
							if (!courseIds.includes(courseId)) continue;
						}
						lexicalHits.push({ id: row.id, score: Number(row.score) });
						if (lexicalHits.length >= Math.max(limit * 4, 100)) break;
					}
				} else {
					const index = ensureLevel2NodeBm25();
					const rawHits = index.search(query.query);
					for (const hit of rawHits) {
						if (!includeRetired && hit.item.retired) continue;
						if (courseId && !hit.item.courseIds.includes(courseId)) continue;
						lexicalHits.push({ id: hit.id, score: hit.score });
						if (lexicalHits.length >= Math.max(limit * 4, 100)) break;
					}
				}
			}

			// Optional vector similarity over contiguous Float32Array node_vectors buffer.
			const vectorHits: Array<{ id: string; score: number }> = [];
			if (query.queryVector && query.queryVector.length > 0) {
				ensureNodeVectorBuffer();
				if (nodeVecDims === query.queryVector.length && nodeVecIds.length > 0) {
					const qNorm = new Float32Array(nodeVecDims);
					if (normalizeInto(query.queryVector, qNorm, 0)) {
						for (let i = 0; i < nodeVecIds.length; i++) {
							if (!includeRetired && nodeVecRetired[i] === 1) continue;
							if (courseId && !(nodeVecCourseIds[i]?.includes(courseId) ?? false)) continue;
							const base = i * nodeVecDims;
							let dot = 0;
							for (let d = 0; d < nodeVecDims; d++) {
								dot += (nodeVecBuffer[base + d] ?? 0) * (qNorm[d] ?? 0);
							}
							vectorHits.push({ id: nodeVecIds[i]!, score: dot });
						}
						vectorHits.sort((a, b) =>
							b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
						);
					}
				}
			}

			const bm25ScoreById = new Map(lexicalHits.map((h) => [h.id, h.score]));
			const vectorScoreById = new Map(vectorHits.map((h) => [h.id, h.score]));

			if (lexicalHits.length > 0 && vectorHits.length > 0) {
				const fused = fuseBm25AndVectorRankings(lexicalHits, vectorHits, { limit });
				return fused.map((hit) => ({
					id: hit.id,
					score: hit.rrfScore,
					bm25Score: bm25ScoreById.get(hit.id),
					vectorScore: vectorScoreById.get(hit.id),
				}));
			}

			if (lexicalHits.length > 0) {
				return lexicalHits.slice(0, limit).map((hit) => ({
					id: hit.id,
					score: hit.score,
					bm25Score: hit.score,
				}));
			}

			return vectorHits.slice(0, limit).map((hit) => ({
				id: hit.id,
				score: hit.score,
				vectorScore: hit.score,
			}));
		},

		searchPassageCandidates(query: PassageCandidateQuery): PassageCandidateHit[] {
			const limit = Math.max(1, query.limit ?? 20);
			const prefilterLimit = Math.min(Math.max(1, query.prefilterLimit ?? 200), 200);
			const courseId = query.courseId;

			const ftsQuery = toFtsMatchQuery(query.query);
			if (ftsQuery === null) return [];

			// Stage 1: scope + lexical prefilter capped at Top-200 IDs.
			const stage1Hits: Array<{ id: string; score: number; courseId?: string; text: string }> = [];
			if (level === 1) {
				const sql = courseId
					? `
						SELECT passages.id AS id, passages.course_id AS course_id, passages.text AS text, -bm25(passages_fts) AS score
						FROM passages_fts
						JOIN passages ON passages.id = passages_fts.id
						WHERE passages_fts MATCH ? AND passages.course_id = ?
						ORDER BY score DESC, passages.id ASC
						LIMIT ?
					`
					: `
						SELECT passages.id AS id, passages.course_id AS course_id, passages.text AS text, -bm25(passages_fts) AS score
						FROM passages_fts
						JOIN passages ON passages.id = passages_fts.id
						WHERE passages_fts MATCH ?
						ORDER BY score DESC, passages.id ASC
						LIMIT ?
					`;
				const rows = (
					courseId
						? db.prepare(sql).all(ftsQuery, courseId, prefilterLimit)
						: db.prepare(sql).all(ftsQuery, prefilterLimit)
				) as Array<{ id: string; course_id: string; text: string; score: number }>;

				for (const row of rows) {
					stage1Hits.push({
						id: row.id,
						score: Number(row.score),
						courseId: row.course_id || undefined,
						text: row.text,
					});
				}
			} else {
				const bm25 = getLevel2PassageBm25(courseId);
				for (const hit of bm25.search(query.query, prefilterLimit)) {
					stage1Hits.push({
						id: hit.id,
						score: hit.score,
						courseId: hit.item.courseId,
						text: hit.item.text,
					});
				}
			}

			if (stage1Hits.length === 0) return [];

			const metaById = new Map(stage1Hits.map((h) => [h.id, h]));

			// Stage 2: fetch passage_vectors ONLY for the <=200 Stage-1 IDs.
			if (query.queryVector && query.queryVector.length > 0) {
				const ids = stage1Hits.map((h) => h.id);
				const placeholders = ids.map(() => "?").join(", ");
				const vecRows = db
					.prepare(`SELECT id, dims, vector FROM passage_vectors WHERE id IN (${placeholders})`)
					.all(...ids) as unknown as VectorBlobRow[];

				const vectorHits: Array<{ id: string; score: number }> = [];
				for (const row of vecRows) {
					if (row.dims !== query.queryVector.length || row.vector.byteLength < row.dims * 4) {
						continue;
					}
					const vec = readFloat32FromBlob(row.vector, row.dims);
					const score = cosineSimilarity(query.queryVector, vec);
					if (Number.isFinite(score)) {
						vectorHits.push({ id: row.id, score });
					}
				}
				vectorHits.sort((a, b) =>
					b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
				);

				if (vectorHits.length > 0) {
					const vecScoreById = new Map(vectorHits.map((v) => [v.id, v.score]));
					const fused = fuseBm25AndVectorRankings(stage1Hits, vectorHits, { limit });
					return fused.map((hit) => {
						const meta = metaById.get(hit.id);
						return {
							id: hit.id,
							score: hit.rrfScore,
							bm25Score: meta?.score,
							vectorScore: vecScoreById.get(hit.id),
							courseId: meta?.courseId,
							text: meta?.text,
						};
					});
				}
			}

			return stage1Hits.slice(0, limit).map((hit) => ({
				id: hit.id,
				score: hit.score,
				bm25Score: hit.score,
				courseId: hit.courseId,
				text: hit.text,
			}));
		},

		getCachedNodeStates(nodeIds?: ReadonlyArray<string>, courseId?: string): Record<string, DerivedNodeState> {
			const out: Record<string, DerivedNodeState> = {};
			if (nodeIds && nodeIds.length === 0) return out;
			const table = courseId ? "derived_course_node_states" : "derived_node_states";
			const courseClause = courseId ? " AND course_id = ?" : "";
			const params = courseId ? [...(nodeIds ?? []), courseId] : [...(nodeIds ?? [])];
			const rows =
				nodeIds && nodeIds.length > 0
					? (db
							.prepare(
								`SELECT node_id, state_json FROM ${table} WHERE node_id IN (${nodeIds
									.map(() => "?")
									.join(", ")})${courseClause}`,
							)
							.all(...params) as Array<{ node_id: string; state_json: string }>)
					: courseId
						? (db
								.prepare(`SELECT node_id, state_json FROM ${table} WHERE course_id = ?`)
								.all(courseId) as Array<{ node_id: string; state_json: string }>)
						: (db
								.prepare("SELECT node_id, state_json FROM derived_node_states")
								.all() as Array<{ node_id: string; state_json: string }>);

			for (const row of rows) {
				try {
					out[row.node_id] = JSON.parse(row.state_json) as DerivedNodeState;
				} catch {
					// Skip corrupt cached state JSON.
				}
			}
			return out;
		},

		upsertNodeStateDelta(states: ReadonlyArray<DerivedNodeState>, courseId?: string): number {
			if (states.length === 0) return 0;
			const nowIso = new Date().toISOString();
			const selectStmt = courseId
				? db.prepare(
						"SELECT state_json FROM derived_course_node_states WHERE course_id = ? AND node_id = ?",
					)
				: db.prepare("SELECT state_json FROM derived_node_states WHERE node_id = ?");
			const upsertStmt = courseId
				? db.prepare(`
						INSERT INTO derived_course_node_states (course_id, node_id, state_json, updated_at)
						VALUES (?, ?, ?, ?)
						ON CONFLICT(course_id, node_id) DO UPDATE SET
							state_json = excluded.state_json,
							updated_at = excluded.updated_at
					`)
				: db.prepare(`
						INSERT INTO derived_node_states (node_id, state_json, updated_at)
						VALUES (?, ?, ?)
						ON CONFLICT(node_id) DO UPDATE SET
							state_json = excluded.state_json,
							updated_at = excluded.updated_at
					`);
			let writes = 0;
			db.exec("BEGIN IMMEDIATE");
			try {
				for (const state of states) {
					const json = JSON.stringify(state);
					const existing = (
						courseId ? selectStmt.get(courseId, state.nodeId) : selectStmt.get(state.nodeId)
					) as { state_json: string } | undefined;
					if (existing?.state_json === json) continue;
					if (courseId) {
						upsertStmt.run(courseId, state.nodeId, json, nowIso);
					} else {
						upsertStmt.run(state.nodeId, json, nowIso);
					}
					writes += 1;
				}
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {
					// Ignore rollback failure.
				}
				throw error;
			}
			maybeCheckpoint(false, writes);
			return states.length;
		},

		upsertVectors(entries: ReadonlyArray<VectorUpsertEntry>): number {
			if (entries.length === 0) return 0;
			const upsertNodeVec = db.prepare(`
				INSERT INTO node_vectors (id, model, dims, text_hash, vector, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					model = excluded.model,
					dims = excluded.dims,
					text_hash = excluded.text_hash,
					vector = excluded.vector,
					updated_at = excluded.updated_at
			`);
			const upsertPassageVec = db.prepare(`
				INSERT INTO passage_vectors (id, model, dims, text_hash, vector, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					model = excluded.model,
					dims = excluded.dims,
					text_hash = excluded.text_hash,
					vector = excluded.vector,
					updated_at = excluded.updated_at
			`);
			const selectNodeVec = db.prepare(
				"SELECT id, model, dims, text_hash, vector FROM node_vectors WHERE id = ?",
			);
			const selectPassageVec = db.prepare(
				"SELECT id, model, dims, text_hash, vector FROM passage_vectors WHERE id = ?",
			);
			const nowIso = new Date().toISOString();
			let count = 0;
			let writes = 0;
			let touchedNodeVecs = false;

			db.exec("BEGIN IMMEDIATE");
			try {
				for (const entry of entries) {
					const { dims, bytes } = toFloat32Bytes(entry.vector);
					if (dims === 0) continue;
					const isNode = entry.targetKind === "node";
					const textHash = entry.textHash ?? "";
					const existing = (
						isNode ? selectNodeVec.get(entry.id) : selectPassageVec.get(entry.id)
					) as unknown as StoredVectorRow | undefined;
					if (
						existing &&
						existing.model === entry.model &&
						existing.dims === dims &&
						existing.text_hash === textHash &&
						bytesEqual(existing.vector, bytes)
					) {
						count += 1;
						continue;
					}
					if (isNode) {
						upsertNodeVec.run(entry.id, entry.model, dims, textHash, bytes, nowIso);
						touchedNodeVecs = true;
					} else {
						upsertPassageVec.run(entry.id, entry.model, dims, textHash, bytes, nowIso);
					}
					writes += 1;
					count += 1;
				}
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {
					// Ignore rollback failure.
				}
				throw error;
			}

			if (touchedNodeVecs) nodeVecDirty = true;
			maybeCheckpoint(false, writes);
			return count;
		},

		getNodeVectors(nodeIds?: ReadonlyArray<string>): Record<string, Float32Array> {
			const out: Record<string, Float32Array> = {};
			const rows = db
				.prepare("SELECT id, dims, vector FROM node_vectors")
				.all() as Array<{ id: string; dims: number; vector: Uint8Array }>;
			const filter = nodeIds ? new Set(nodeIds) : null;
			for (const row of rows) {
				if (filter && !filter.has(row.id)) continue;
				const byteLen = row.dims * 4;
				if (!Number.isInteger(row.dims) || row.dims <= 0 || row.vector.byteLength !== byteLen) continue;
				const copy = new Uint8Array(byteLen);
				copy.set(row.vector);
				out[row.id] = new Float32Array(copy.buffer);
			}
			return out;
		},

		getMissingVectorTargets(
			model: string,
			targetKind?: "node" | "passage",
			limit?: number,
		): VectorTargetRecord[] {
			const targets: VectorTargetRecord[] = [];
			const cap = typeof limit === "number" && limit >= 0 ? limit : Number.POSITIVE_INFINITY;

			if (!targetKind || targetKind === "node") {
				const rows = db
					.prepare(
						`
						SELECT nodes.id AS id, nodes.name AS name, nodes.statement AS statement
						FROM nodes
						LEFT JOIN node_vectors ON node_vectors.id = nodes.id AND node_vectors.model = ?
						WHERE nodes.retired = 0 AND node_vectors.id IS NULL
						ORDER BY nodes.id ASC
					`,
					)
					.all(model) as Array<{ id: string; name: string; statement: string }>;
				for (const row of rows) {
					if (targets.length >= cap) break;
					targets.push({
						targetKind: "node",
						id: row.id,
						text: `${row.name}: ${row.statement}`,
						model,
					});
				}
			}

			if ((!targetKind || targetKind === "passage") && targets.length < cap) {
				const rows = db
					.prepare(
						`
						SELECT passages.id AS id, passages.title AS title, passages.text AS text
						FROM passages
						LEFT JOIN passage_vectors ON passage_vectors.id = passages.id AND passage_vectors.model = ?
						WHERE passage_vectors.id IS NULL
						ORDER BY passages.id ASC
					`,
					)
					.all(model) as Array<{ id: string; title: string; text: string }>;
				for (const row of rows) {
					if (targets.length >= cap) break;
					targets.push({
						targetKind: "passage",
						id: row.id,
						text: row.title ? `${row.title}\n${row.text}` : row.text,
						model,
					});
				}
			}

			return targets;
		},

		rebuildAll(input: DerivedIndexRebuildInput): DerivedIndexStatus {
			const writes = reconcileRebuild(input);
			maybeCheckpoint(true, writes);
			return driver.getStatus();
		},

		close(): void {
			try {
				db.close();
			} catch {
				// Ignore double close.
			}
		},
	};

	return driver;
}
