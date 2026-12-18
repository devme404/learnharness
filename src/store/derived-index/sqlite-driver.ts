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

interface VectorBlobRow {
	id: string;
	dims: number;
	vector: Uint8Array;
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

function deleteSqliteFiles(dbPath: string): void {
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
		db.exec(
			"CREATE VIRTUAL TABLE IF NOT EXISTS _dtudy_fts5_probe USING fts5(id UNINDEXED, tokens);" +
				"DROP TABLE IF EXISTS _dtudy_fts5_probe;",
		);
		return true;
	} catch {
		return false;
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
		const instance = new sqliteMod.DatabaseSync(dbPath);
		instance.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
		const hasFts5 = options.forceLevel === 2 ? false : probeFts5(instance);
		const driverLevel: 1 | 2 = hasFts5 ? 1 : 2;
		initSchema(instance, driverLevel === 1);
		ensureMasteryProjectionVersion(instance);
		// Quick sanity query to detect truncated or corrupt existing database files.
		instance.prepare("SELECT COUNT(*) AS cnt FROM watermarks").get();
		return { db: instance, level: driverLevel };
	};

	let opened: { db: DatabaseSyncType; level: 1 | 2 };
	try {
		opened = openAndPrepare();
	} catch {
		deleteSqliteFiles(dbPath);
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

	function upsertNodesAndPassagesTx(input: DerivedIndexSyncInput): DerivedIndexSyncResult {
		let nodesIndexed = 0;
		let passagesIndexed = 0;
		let statesUpdated = 0;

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

		const nowIso = new Date().toISOString();
		db.exec("BEGIN IMMEDIATE");
		try {
			if (input.nodes && input.nodes.length > 0) {
				for (const node of input.nodes) {
					const tokens = buildNodeFtsTokens(node);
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
						deleteNodeFtsStmt.run(node.id);
						if (tokens.length > 0) insertNodeFtsStmt.run(node.id, tokens);
					}
					nodesIndexed += 1;
				}
				bm25NodesDirty = true;
				nodeVecDirty = true;
			}

			if (input.retiredNodeIds && input.retiredNodeIds.length > 0) {
				for (const retiredId of input.retiredNodeIds) {
					retireNodeStmt.run(retiredId);
				}
				bm25NodesDirty = true;
				nodeVecDirty = true;
			}

			if (input.passages && input.passages.length > 0) {
				for (const passage of input.passages) {
					const tokens = buildPassageFtsTokens(passage);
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
						deletePassageFtsStmt.run(passage.id);
						if (tokens.length > 0) {
							insertPassageFtsStmt.run(passage.id, passage.courseId ?? "", tokens);
						}
					}
					passagesIndexed += 1;
				}
				bm25PassagesDirty = true;
			}

			if (input.nodeStates && input.nodeStates.length > 0) {
				for (const state of input.nodeStates) {
					upsertStateStmt.run(state.nodeId, JSON.stringify(state), nowIso);
					statesUpdated += 1;
				}
			}

			if (input.watermarks && input.watermarks.length > 0) {
				for (const wm of input.watermarks) {
					upsertWatermarkStmt.run(
						wm.ledgerName,
						wm.byteOffset,
						wm.lineCount,
						wm.mtimeMs,
						wm.updatedAt,
					);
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

		return { nodesIndexed, passagesIndexed, statesUpdated };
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
			db.exec("BEGIN IMMEDIATE");
			try {
				if (courseId) {
					const stmt = db.prepare(`
						INSERT INTO derived_course_node_states (course_id, node_id, state_json, updated_at)
						VALUES (?, ?, ?, ?)
						ON CONFLICT(course_id, node_id) DO UPDATE SET
							state_json = excluded.state_json,
							updated_at = excluded.updated_at
					`);
					for (const state of states) {
						stmt.run(courseId, state.nodeId, JSON.stringify(state), nowIso);
					}
				} else {
					const stmt = db.prepare(`
						INSERT INTO derived_node_states (node_id, state_json, updated_at)
						VALUES (?, ?, ?)
						ON CONFLICT(node_id) DO UPDATE SET
							state_json = excluded.state_json,
							updated_at = excluded.updated_at
					`);
					for (const state of states) {
						stmt.run(state.nodeId, JSON.stringify(state), nowIso);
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
			const nowIso = new Date().toISOString();
			let count = 0;
			let touchedNodeVecs = false;

			db.exec("BEGIN IMMEDIATE");
			try {
				for (const entry of entries) {
					const { dims, bytes } = toFloat32Bytes(entry.vector);
					if (dims === 0) continue;
					if (entry.targetKind === "node") {
						upsertNodeVec.run(
							entry.id,
							entry.model,
							dims,
							entry.textHash ?? "",
							bytes,
							nowIso,
						);
						touchedNodeVecs = true;
					} else {
						upsertPassageVec.run(
							entry.id,
							entry.model,
							dims,
							entry.textHash ?? "",
							bytes,
							nowIso,
						);
					}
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
			return count;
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
			db.exec("BEGIN IMMEDIATE");
			try {
				db.exec(`
					DELETE FROM nodes;
					DELETE FROM passages;
					DELETE FROM node_vectors;
					DELETE FROM passage_vectors;
					DELETE FROM derived_node_states;
					DELETE FROM derived_course_node_states;
					DELETE FROM watermarks;
				`);
				if (level === 1) {
					db.exec("DELETE FROM nodes_fts; DELETE FROM passages_fts;");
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

			nodeVecDirty = true;
			bm25NodesDirty = true;
			bm25PassagesDirty = true;

			upsertNodesAndPassagesTx({
				nodes: input.nodes,
				passages: input.passages,
				nodeStates: input.nodeStates,
				watermarks: input.watermarks,
				retiredNodeIds: input.retiredNodeIds,
			});

			if (input.vectors && input.vectors.length > 0) {
				driver.upsertVectors(input.vectors);
			}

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
