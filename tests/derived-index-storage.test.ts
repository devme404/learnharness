/**
 * Storage/contention regression coverage for the derived index (Phase 5).
 *
 * Uses isolated synthetic fixtures only: no live model/provider calls, no live
 * data directory access, and no production SQLite files.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import type { DerivedNodeState } from "../src/core/contracts/epistemic.ts";
import type {
	DerivedIndexRebuildInput,
	DerivedIndexStatus,
	IndexedNodeRecord,
	IndexedPassageRecord,
	VectorUpsertEntry,
} from "../src/core/ports.ts";
import { createInitialDerivedNodeState } from "../src/core/epistemic/replay.ts";
import { createDerivedIndex } from "../src/store/derived-index/index.ts";
import {
	DERIVED_INDEX_STORAGE_LIMITS,
	createSqliteDriver,
	loadNodeSqlite,
} from "../src/store/derived-index/sqlite-driver.ts";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-derived-index-storage-"));

after(() => {
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function fileSize(filePath: string): number {
	try {
		return fs.statSync(filePath).size;
	} catch {
		return 0;
	}
}

function fileStat(filePath: string): { ino: number; size: number; mtimeNs: bigint } {
	const stat = fs.statSync(filePath, { bigint: true });
	return {
		ino: Number(stat.ino),
		size: Number(stat.size),
		mtimeNs: stat.mtimeNs,
	};
}

function makeNodes(count: number, prefix = "n"): IndexedNodeRecord[] {
	const nodes: IndexedNodeRecord[] = [];
	for (let i = 0; i < count; i++) {
		nodes.push({
			id: `${prefix}_${i}`,
			name: `Synthetic Node ${i}`,
			statement: `synthetic gradient concept ${i} unique${i}`,
			aliases: [`alias-${i}`],
			courseIds: ["synth-course"],
			canonicalKey: `synthetic_key_${i}`,
			regime: ["synthetic_regime"],
		});
	}
	return nodes;
}

function makePassages(count: number, repeat = 6): IndexedPassageRecord[] {
	const passages: IndexedPassageRecord[] = [];
	for (let i = 0; i < count; i++) {
		passages.push({
			id: `p_${i}`,
			courseId: "synth-course",
			title: `Synthetic Passage ${i}`,
			text: `synthetic passage optimization content ${i} `.repeat(repeat),
			nodeIds: [`n_${i % Math.max(1, count)}`],
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
	}
	return passages;
}

function makeVectors(nodeCount: number, passageCount: number, model = "synthetic-model"): VectorUpsertEntry[] {
	const vectors: VectorUpsertEntry[] = [];
	for (let i = 0; i < nodeCount; i++) {
		vectors.push({
			targetKind: "node",
			id: `n_${i}`,
			model,
			textHash: `node-hash-${i}`,
			vector: [1, i + 1, 0, 0],
		});
	}
	for (let i = 0; i < passageCount; i++) {
		vectors.push({
			targetKind: "passage",
			id: `p_${i}`,
			model,
			textHash: `passage-hash-${i}`,
			vector: [0, 0, i + 1, 1],
		});
	}
	return vectors;
}

function makeWatermark(lineCount = 3) {
	return {
		ledgerName: "nodes.jsonl",
		byteOffset: 512,
		lineCount,
		mtimeMs: 1700000000000,
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
}

function makeState(nodeId: string, stability = 4.5): DerivedNodeState {
	const base = createInitialDerivedNodeState(nodeId);
	return {
		...base,
		grounding: "derived_once",
		tier: 2,
		fsrs: { ...base.fsrs, stability, reps: 1, state: 2 },
	};
}

function normalizeStatus(status: DerivedIndexStatus) {
	return {
		ready: status.ready,
		nodeCount: status.nodeCount,
		passageCount: status.passageCount,
		nodeVectorCount: status.nodeVectorCount,
		passageVectorCount: status.passageVectorCount,
		watermarks: status.watermarks,
	};
}

function holdWriteLock(dbPath: string): { keeper: DatabaseSync } {
	const keeper = new DatabaseSync(dbPath, { timeout: DERIVED_INDEX_STORAGE_LIMITS.busyTimeoutMs });
	keeper.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=250;");
	const writer = new DatabaseSync(dbPath, { timeout: DERIVED_INDEX_STORAGE_LIMITS.busyTimeoutMs });
	writer.exec("BEGIN IMMEDIATE");
	writer
		.prepare("UPDATE index_meta SET value = ? WHERE key = ?")
		.run("1", "mastery_projection_version");
	writer.prepare("UPDATE nodes SET statement = ? WHERE id = ?").run("committed-before-lock", "n_0");
	writer.exec("COMMIT");
	writer.close();
	// Keep `keeper` open so the WAL retains the committed frames above.
	keeper.exec("BEGIN IMMEDIATE");
	keeper.prepare("UPDATE nodes SET statement = ? WHERE id = ?").run("uncommitted-under-lock", "n_0");
	return { keeper };
}

for (const level of [1, 2] as const) {
	describe(`DerivedIndex SQLite storage (level ${level})`, () => {
		it("reuses/bounds WAL across repeated nightly rebuilds and skips unchanged incremental writes", async () => {
			const indexDir = path.join(TMP_ROOT, `repeat-level-${level}`);
			const dbPath = path.join(indexDir, "derived.sqlite");
			const nodes = makeNodes(24);
			const passages = makePassages(24, 4);
			const vectors = makeVectors(24, 24);
			const input: DerivedIndexRebuildInput = {
				nodes,
				passages,
				nodeStates: [makeState("n_0", 6.2)],
				watermarks: [makeWatermark()],
				vectors,
			};
			const idx = createDerivedIndex({ indexDir, forceLevel: level });
			try {
				const initialStatus = await idx.rebuildAll(input);
				const baselineDb = fileStat(dbPath);
				const walSizes: number[] = [fileSize(`${dbPath}-wal`)];
				for (let rebuild = 0; rebuild < 5; rebuild++) {
					const status = await idx.rebuildAll(input);
					assert.deepEqual(normalizeStatus(status), normalizeStatus(initialStatus));
					walSizes.push(fileSize(`${dbPath}-wal`));
					assert.equal(fileStat(dbPath).mtimeNs, baselineDb.mtimeNs);
				}
				assert.equal(
					walSizes.every((size) => size <= 64 * 1024),
					true,
					`repeated identical rebuilds should keep WAL bounded: ${walSizes.join(",")}`,
				);

				// Small nightly content changes should also stay bounded, not grow linearly.
				const changedWalSizes: number[] = [];
				for (let rebuild = 0; rebuild < 4; rebuild++) {
					const changedNodes = nodes.map((node, i) =>
						i === 0
							? { ...node, statement: `${node.statement} revision-${rebuild}` }
							: node,
					);
					await idx.rebuildAll({ ...input, nodes: changedNodes });
					changedWalSizes.push(fileSize(`${dbPath}-wal`));
				}
				assert.equal(
					changedWalSizes.every((size) => size <= DERIVED_INDEX_STORAGE_LIMITS.journalSizeLimitBytes),
					true,
					`single-record rebuild WAL should stay bounded: ${changedWalSizes.join(",")}`,
				);
				assert.equal(changedWalSizes[3]! <= Math.max(changedWalSizes[0]!, 64 * 1024), true);

				// Unchanged incremental sync does not append WAL frames; a changed sync does,
				// and repeating the same changed sync is again write-free.
				const currentNodes = nodes.map((node, i) =>
					i === 0 ? { ...node, statement: `${node.statement} revision-3` } : node,
				);
				const syncInput = {
					nodes: currentNodes,
					passages,
					nodeStates: [makeState("n_0", 6.2)],
					watermarks: [makeWatermark()],
				};
				await idx.syncIncremental(syncInput);
				const afterNoopSyncWal = fileSize(`${dbPath}-wal`);
				assert.equal(afterNoopSyncWal, 0);

				const changedSyncNodes = currentNodes.map((node, i) =>
					i === 0 ? { ...node, statement: "changed incremental statement" } : node,
				);
				await idx.syncIncremental({ nodes: changedSyncNodes });
				const afterChangedSyncWal = fileSize(`${dbPath}-wal`);
				assert.equal(afterChangedSyncWal > 0, true);
				const hits = await idx.searchNodeCandidates({ query: "incremental" });
				assert.equal(hits.some((hit) => hit.id === "n_0"), true);
				const changedSyncStat = fileStat(`${dbPath}-wal`);
				await idx.syncIncremental({ nodes: changedSyncNodes });
				assert.equal(fileSize(`${dbPath}-wal`), afterChangedSyncWal);
				assert.equal(fileStat(`${dbPath}-wal`).mtimeNs, changedSyncStat.mtimeNs);

				// Repeated identical state/vector deltas are no-ops too.
				const state = makeState("n_1", 8.1);
				await idx.upsertNodeStateDelta([state]);
				const afterFirstDelta = fileSize(`${dbPath}-wal`);
				await idx.upsertNodeStateDelta([state]);
				assert.equal(fileSize(`${dbPath}-wal`), afterFirstDelta);

				const vectorEntry = vectors[0]!;
				await idx.upsertVectors([vectorEntry]);
				const afterFirstVector = fileSize(`${dbPath}-wal`);
				await idx.upsertVectors([vectorEntry]);
				assert.equal(fileSize(`${dbPath}-wal`), afterFirstVector);
			} finally {
				await idx.close();
			}
		});

		it("handles reader contention non-destructively and reclaims WAL after release", async () => {
			const indexDir = path.join(TMP_ROOT, `reader-level-${level}`);
			const dbPath = path.join(indexDir, "derived.sqlite");
			const nodes = makeNodes(30);
			const passages = makePassages(30, 4);
			const vectors = makeVectors(30, 30);
			const input: DerivedIndexRebuildInput = {
				nodes,
				passages,
				nodeStates: [makeState("n_0", 5.5)],
				watermarks: [makeWatermark()],
				vectors,
			};
			const idx = createDerivedIndex({ indexDir, forceLevel: level });
			let reader: DatabaseSync | null = null;
			try {
				await idx.rebuildAll(input);
				reader = new DatabaseSync(dbPath);
				reader.exec("BEGIN");
				const snapshotCount = (
					reader.prepare("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number }
				).cnt;
				assert.equal(snapshotCount, nodes.length);

				const firstChanged = input.nodes.map((node, i) =>
					i === 0 ? { ...node, statement: "changed under reader one" } : node,
				);
				const startedAt = Date.now();
				await idx.rebuildAll({ ...input, nodes: firstChanged });
				const elapsedMs = Date.now() - startedAt;
				// TRUNCATE checkpoint runs with busy_timeout=0, so a reader cannot add a wait.
				assert.equal(elapsedMs < 2000, true, `rebuild under reader took ${elapsedMs}ms`);

				const dbStatBefore = fileStat(dbPath);
				const walSizeAfterFirst = fileSize(`${dbPath}-wal`);
				assert.equal(fs.existsSync(dbPath), true);
				assert.equal(fs.existsSync(`${dbPath}-wal`), true);
				assert.equal(fs.existsSync(`${dbPath}-shm`), true);
				assert.equal(walSizeAfterFirst > 0, true, "reader-pinned WAL may retain frames");
				assert.equal(
					(reader.prepare("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number }).cnt,
					nodes.length,
					"reader snapshot must remain stable",
				);

				const secondChanged = input.nodes.map((node, i) =>
					i === 0 ? { ...node, statement: "changed under reader two" } : node,
				);
				await idx.rebuildAll({ ...input, nodes: secondChanged });
				const walSizeAfterSecond = fileSize(`${dbPath}-wal`);
				assert.equal(walSizeAfterSecond >= walSizeAfterFirst, true);
				assert.equal(fileStat(dbPath).ino, dbStatBefore.ino, "DB file must not be replaced");
				assert.equal(
					(reader.prepare("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number }).cnt,
					nodes.length,
				);

				reader.exec("COMMIT");
				reader.close();

				// The next bulk rebuild checkpoints/truncates even when the data is unchanged.
				const status = await idx.rebuildAll({ ...input, nodes: secondChanged });
				assert.equal(status.nodeCount, nodes.length);
				assert.equal(fileSize(`${dbPath}-wal`) <= DERIVED_INDEX_STORAGE_LIMITS.journalSizeLimitBytes, true);
				assert.equal(
					(await idx.searchNodeCandidates({ query: "reader" })).some((hit) => hit.id === "n_0"),
					true,
				);
			} finally {
				try {
					reader?.close();
				} catch {
					// Already closed after COMMIT.
				}
				await idx.close();
			}
		});

		it("bounds journal retention after large contended bulk work", async () => {
			const indexDir = path.join(TMP_ROOT, `journal-level-${level}`);
			const dbPath = path.join(indexDir, "derived.sqlite");
			const passages = makePassages(900, 50);
			const idx = createDerivedIndex({ indexDir, forceLevel: level });
			let reader: DatabaseSync | null = null;
			try {
				await idx.rebuildAll({ nodes: [], passages, nodeStates: [] });
				reader = new DatabaseSync(dbPath);
				reader.exec("BEGIN");
				reader.prepare("SELECT COUNT(*) FROM passages").get();
				const changedText = passages.map((passage) => ({
					...passage,
					text: `${passage.text} revised`,
				}));
				await idx.rebuildAll({ nodes: [], passages: changedText, nodeStates: [] });
				const contendedWal = fileSize(`${dbPath}-wal`);
				assert.equal(
					contendedWal > DERIVED_INDEX_STORAGE_LIMITS.journalSizeLimitBytes,
					true,
					`fixture should exceed the retention limit under a pinned reader (got ${contendedWal})`,
				);

				reader.exec("COMMIT");
				reader.close();

				// A small subsequent write observes WAL growth over the limit and runs the
				// non-blocking truncate checkpoint without waiting for any reader.
				await idx.syncIncremental({
					nodes: [
						{
							id: "n_after_large",
							name: "After Large",
							statement: "post bulk checkpoint",
							aliases: [],
							courseIds: ["synth-course"],
						},
					],
				});
				const boundedWal = fileSize(`${dbPath}-wal`);
				assert.equal(
					boundedWal <= DERIVED_INDEX_STORAGE_LIMITS.journalSizeLimitBytes,
					true,
					`WAL should shrink within the journal limit after release (got ${boundedWal})`,
				);
				const status = await idx.getStatus();
				assert.equal(status.passageCount, 900);
				assert.equal(status.nodeCount, 1);
			} finally {
				try {
					reader?.close();
				} catch {
					// Already closed after COMMIT.
				}
				await idx.close();
			}
		});
	});
}

describe("DerivedIndex contention, recovery, and parity", () => {
	it("does not unlink SQLite/WAL on persistent or transient busy and retries after release", async () => {
		const sqliteMod = await loadNodeSqlite();
		assert.ok(sqliteMod, "node:sqlite should be available on this runtime");

		const directDir = path.join(TMP_ROOT, "busy-direct");
		const directDb = path.join(directDir, "derived.sqlite");
		let direct = createSqliteDriver(sqliteMod, directDb, { forceLevel: 1 });
		direct.syncIncremental({ nodes: makeNodes(2) });
		direct.close();

		const { keeper } = holdWriteLock(directDb);
		try {
			const dbBefore = fileStat(directDb);
			const walBefore = fileStat(`${directDb}-wal`);
			assert.equal(walBefore.size > 0, true);
			assert.throws(
				() => createSqliteDriver(sqliteMod, directDb, { forceLevel: 1 }),
				(error: unknown) => {
					assert.equal((error as { errcode?: number }).errcode! & 0xff, 5);
					return true;
				},
			);
			const dbAfter = fileStat(directDb);
			const walAfter = fileStat(`${directDb}-wal`);
			assert.equal(dbAfter.ino, dbBefore.ino);
			assert.equal(dbAfter.size, dbBefore.size);
			assert.equal(walAfter.ino, walBefore.ino);
			assert.equal(walAfter.size, walBefore.size);
			assert.equal(fs.existsSync(`${directDb}-shm`), true);
		} finally {
			keeper.exec("ROLLBACK");
			keeper.close();
		}

		direct = createSqliteDriver(sqliteMod, directDb, { forceLevel: 1 });
		try {
			assert.equal(direct.level, 1);
			assert.equal(direct.getStatus().nodeCount, 2);
			const inspect = new DatabaseSync(directDb);
			const row = inspect
				.prepare("SELECT statement FROM nodes WHERE id = ?")
				.get("n_0") as { statement: string };
			inspect.close();
			assert.equal(row.statement, "committed-before-lock");
		} finally {
			direct.close();
		}

		// Worker-level contention surfaces an error instead of switching to stale
		// Level 3 state, leaves files untouched, and retries successfully later.
		const workerDir = path.join(TMP_ROOT, "busy-worker");
		const workerDb = path.join(workerDir, "derived.sqlite");
		const seed = createSqliteDriver(sqliteMod, workerDb, { forceLevel: 1 });
		seed.syncIncremental({ nodes: makeNodes(2) });
		seed.close();
		const held = holdWriteLock(workerDb);
		const index = createDerivedIndex({ indexDir: workerDir, forceLevel: 1 });
		try {
			const dbBefore = fileStat(workerDb);
			const walBefore = fileStat(`${workerDb}-wal`);
			await assert.rejects(() => index.getStatus(), /locked|busy/i);
			assert.equal(fileStat(workerDb).ino, dbBefore.ino);
			assert.equal(fileStat(`${workerDb}-wal`).ino, walBefore.ino);
			assert.equal(fileStat(`${workerDb}-wal`).size, walBefore.size);

			held.keeper.exec("ROLLBACK");
			held.keeper.close();
			const status = await index.getStatus();
			assert.equal(status.level, 1);
			assert.equal(status.nodeCount, 2);
		} finally {
			try {
				held.keeper.close();
			} catch {
				// Already closed.
			}
			await index.close();
		}

		// A lock released inside the bounded busy timeout lets open succeed.
		const transientDir = path.join(TMP_ROOT, "busy-transient");
		const transientDb = path.join(transientDir, "derived.sqlite");
		let seeded = createSqliteDriver(sqliteMod, transientDb, { forceLevel: 1 });
		seeded.syncIncremental({ nodes: makeNodes(2) });
		seeded.close();
		const stale = new DatabaseSync(transientDb);
		stale.exec("UPDATE index_meta SET value = '1' WHERE key = 'mastery_projection_version'");
		stale.close();
		const locker = new Worker(
			`
			const { parentPort, workerData } = require("node:worker_threads");
			const { DatabaseSync } = require("node:sqlite");
			const db = new DatabaseSync(workerData.path);
			db.exec("BEGIN IMMEDIATE");
			db.exec("UPDATE nodes SET statement = 'transient-uncommitted' WHERE id = 'n_0'");
			parentPort.postMessage("locked");
			setTimeout(() => {
				try { db.exec("ROLLBACK"); } catch {}
				try { db.close(); } catch {}
				parentPort.postMessage("released");
			}, 100);
			`,
			{ eval: true, workerData: { path: transientDb } },
		);
		try {
			await new Promise<void>((resolve, reject) => {
				locker.on("message", (message: string) => {
					if (message !== "locked") return;
					try {
						const opened = createSqliteDriver(sqliteMod, transientDb, { forceLevel: 1 });
						assert.equal(opened.level, 1);
						opened.close();
						resolve();
					} catch (error) {
						reject(error);
					}
				});
				locker.on("error", reject);
			});
		} finally {
			await locker.terminate();
		}
		seeded = createSqliteDriver(sqliteMod, transientDb, { forceLevel: 1 });
		try {
			assert.equal(seeded.getStatus().nodeCount, 2);
		} finally {
			seeded.close();
		}
	});

	it("recovers from genuine corruption after contention-safe cleanup", async () => {
		const sqliteMod = await loadNodeSqlite();
		assert.ok(sqliteMod);
		const dir = path.join(TMP_ROOT, "corrupt-recovery");
		const dbPath = path.join(dir, "derived.sqlite");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(dbPath, "NOT_A_VALID_SQLITE_HEADER_BYTES", "utf-8");
		const driver = createSqliteDriver(sqliteMod, dbPath, { forceLevel: 1 });
		try {
			assert.equal(driver.level, 1);
			assert.equal(driver.getStatus().ready, true);
			driver.syncIncremental({ nodes: makeNodes(1) });
			assert.equal(driver.searchNodeCandidates({ query: "gradient" })[0]?.id, "n_0");
		} finally {
			driver.close();
		}
	});

	it("keeps Level 3 no-op rebuilds, syncs, states and vectors write-free", async () => {
		const indexDir = path.join(TMP_ROOT, "fallback-noop");
		const nodes = makeNodes(12);
		const passages = makePassages(12, 4);
		const vectors = makeVectors(12, 12);
		const input: DerivedIndexRebuildInput = {
			nodes,
			passages,
			nodeStates: [makeState("n_0", 5.2)],
			watermarks: [makeWatermark()],
			vectors,
		};
		const stateFile = path.join(indexDir, "fallback-index.json");
		const binFile = path.join(indexDir, "vectors.1.bin");
		const idx = createDerivedIndex({ indexDir, forceLevel: 3 });
		try {
			const status = await idx.rebuildAll(input);
			const stateBefore = fileStat(stateFile);
			const binBefore = fileStat(binFile);
			for (let rebuild = 0; rebuild < 4; rebuild++) {
				const repeated = await idx.rebuildAll(input);
				assert.deepEqual(normalizeStatus(repeated), normalizeStatus(status));
				assert.equal(fileStat(stateFile).mtimeNs, stateBefore.mtimeNs);
				assert.equal(fileStat(binFile).mtimeNs, binBefore.mtimeNs);
			}

			await idx.syncIncremental({
				nodes,
				passages,
				nodeStates: [makeState("n_0", 5.2)],
				watermarks: [makeWatermark()],
			});
			assert.equal(fileStat(stateFile).mtimeNs, stateBefore.mtimeNs);

			const changedNodes = nodes.map((node, i) =>
				i === 0 ? { ...node, statement: "fallback changed statement" } : node,
			);
			await idx.syncIncremental({ nodes: changedNodes });
			const stateAfterChange = fileStat(stateFile);
			assert.notEqual(stateAfterChange.ino, stateBefore.ino);
			assert.equal(
				(await idx.searchNodeCandidates({ query: "fallback changed" }))[0]?.id,
				"n_0",
			);
			const changedStat = fileStat(stateFile);
			await idx.syncIncremental({ nodes: changedNodes });
			assert.equal(fileStat(stateFile).mtimeNs, changedStat.mtimeNs);

			const stateDelta = makeState("n_1", 7.7);
			await idx.upsertNodeStateDelta([stateDelta]);
			const afterDelta = fileStat(stateFile);
			await idx.upsertNodeStateDelta([stateDelta]);
			assert.equal(fileStat(stateFile).mtimeNs, afterDelta.mtimeNs);

			await idx.upsertVectors([vectors[0]!]);
			const afterNoopVector = fileStat(binFile);
			assert.equal(afterNoopVector.mtimeNs, binBefore.mtimeNs);
			const changedVector: VectorUpsertEntry = {
				...(vectors[0]! as VectorUpsertEntry),
				textHash: "changed-vector-hash",
				vector: [9, 8, 7, 6],
			};
			await idx.upsertVectors([changedVector]);
			const bins = fs.readdirSync(indexDir).filter((name) => /^vectors\.\d+\.bin$/.test(name));
			assert.deepEqual(bins, ["vectors.2.bin"]);
			assert.equal(fs.existsSync(binFile), false);
			const binAfterChange = fileStat(path.join(indexDir, "vectors.2.bin"));
			await idx.upsertVectors([changedVector]);
			assert.equal(
				fileStat(path.join(indexDir, "vectors.2.bin")).mtimeNs,
				binAfterChange.mtimeNs,
			);
		} finally {
			await idx.close();
		}
	});

	it("keeps rebuild, removal and incremental semantics at parity across all driver levels", async () => {
		const baseNodes = makeNodes(4);
		const basePassages = makePassages(3, 3);
		const baseVectors = makeVectors(4, 3);
		const baseInput: DerivedIndexRebuildInput = {
			nodes: baseNodes,
			passages: basePassages,
			nodeStates: [makeState("n_0", 4.5)],
			watermarks: [makeWatermark(2)],
			vectors: baseVectors,
		};
		const levels = [1, 2, 3] as const;
		const indexes = levels.map((level) =>
			createDerivedIndex({
				indexDir: path.join(TMP_ROOT, `parity-level-${level}`),
				forceLevel: level,
			}),
		);
		try {
			for (let i = 0; i < levels.length; i++) {
				const status = await indexes[i]!.rebuildAll(baseInput);
				assert.equal(status.level, levels[i]);
			}
			const snapshot = async () => {
				const result = [];
				for (const index of indexes) {
					result.push({
						status: normalizeStatus(await index.getStatus()),
						nodeHits: (await index.searchNodeCandidates({ query: "gradient", limit: 10 }))
							.map((hit) => hit.id)
							.sort(),
						passageHits: (
							await index.searchPassageCandidates({ query: "optimization", limit: 10 })
						)
							.map((hit) => hit.id)
							.sort(),
						states: await index.getCachedNodeStates(["n_0", "n_1", "n_new"]),
						missing: (await index.getMissingVectorTargets("synthetic-model"))
							.map((target) => `${target.targetKind}:${target.id}`)
							.sort(),
					});
				}
				return result;
			};

			const initial = await snapshot();
			assert.deepEqual(initial[1], initial[0]);
			assert.deepEqual(initial[2], initial[0]);

			for (const index of indexes) {
				await index.syncIncremental({
					nodes: [
						{
							...baseNodes[0]!,
							statement: "updated gradient node statement",
						},
						{
							id: "n_new",
							name: "New Synthetic Node",
							statement: "new node topic",
							aliases: [],
							courseIds: ["synth-course"],
						},
					],
					passages: [
						...basePassages,
						{
							id: "p_new",
							courseId: "synth-course",
							text: "new synthetic passage topic",
						},
					],
					nodeStates: [makeState("n_0", 7.25)],
					watermarks: [makeWatermark(25)],
				});
				await index.upsertNodeStateDelta([makeState("n_new", 2.5)]);
				await index.upsertVectors([
					{
						targetKind: "node",
						id: "n_new",
						model: "synthetic-model",
						textHash: "new-node-hash",
						vector: [0.25, 0.5, 0.75, 1],
					},
				]);
			}
			const afterIncremental = await snapshot();
			assert.deepEqual(afterIncremental[1], afterIncremental[0]);
			assert.deepEqual(afterIncremental[2], afterIncremental[0]);

			// Rebuild with removals/retirement to exercise diff deletion parity.
			const finalInput: DerivedIndexRebuildInput = {
				nodes: [
					{ ...baseNodes[0]!, statement: "final updated gradient node" },
					{
						id: "n_new",
						name: "New Synthetic Node",
						statement: "new node topic",
						aliases: [],
						courseIds: ["synth-course"],
					},
				],
				retiredNodeIds: ["n_0"],
				passages: [
					{
						...basePassages[2]!,
						text: "final synthetic KKT passage",
					},
				],
				nodeStates: [makeState("n_new", 3.25)],
				watermarks: [makeWatermark(99)],
				vectors: [
					{
						targetKind: "node",
						id: "n_new",
						model: "synthetic-model",
						textHash: "new-node-hash",
						vector: [0.25, 0.5, 0.75, 1],
					},
					{
						targetKind: "passage",
						id: "p_2",
						model: "synthetic-model",
						textHash: "final-passage-hash",
						vector: [1, 0, 1, 0],
					},
				],
			};
			for (const index of indexes) await index.rebuildAll(finalInput);
			const afterFinal = await snapshot();
			assert.deepEqual(afterFinal[1], afterFinal[0]);
			assert.deepEqual(afterFinal[2], afterFinal[0]);
			assert.equal(afterFinal[0]!.status.nodeCount, 2);
			assert.equal(afterFinal[0]!.status.passageCount, 1);
			assert.equal(afterFinal[0]!.status.nodeVectorCount, 1);
			assert.equal(afterFinal[0]!.status.passageVectorCount, 1);
			assert.equal(afterFinal[0]!.status.watermarks["nodes.jsonl"]?.lineCount, 99);
			assert.equal(afterFinal[0]!.states.n_0, undefined);
			assert.equal(afterFinal[0]!.states.n_new?.fsrs.stability, 3.25);
		} finally {
			for (const index of indexes) await index.close();
		}
	});
});
