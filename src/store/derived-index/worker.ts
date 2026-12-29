/**
 * Background worker thread for `DerivedIndexPort`.
 *
 * Performs three-level native-dependency-free capability probing:
 *  - Level 1: `node:sqlite` (`DatabaseSync`, WAL) + `FTS5` + BLOB vector tables
 *  - Level 2: `node:sqlite` (WAL) + BLOB vector tables + pure JS `createBm25Index`
 *  - Level 3: pure JS `createBm25Index` + generational `vectors.<gen>.bin`
 *
 * Strictly compatible with Node 24/26 native type-stripping (no `enum`, no
 * constructor parameter properties, explicit `import type`, `.ts` extensions).
 */

import { parentPort, workerData } from "node:worker_threads";
import type { DerivedNodeState } from "../../core/contracts/epistemic.ts";
import type {
	DerivedIndexDriverLevel,
	DerivedIndexRebuildInput,
	DerivedIndexSyncInput,
	NodeCandidateQuery,
	PassageCandidateQuery,
	VectorUpsertEntry,
} from "../../core/ports.ts";
import { createFallbackDriver } from "./fallback-driver.ts";
import {
	createSqliteDriver,
	isSqliteContentionError,
	loadNodeSqlite,
	type DerivedIndexDriver,
} from "./sqlite-driver.ts";

export interface DerivedIndexWorkerConfig {
	indexDir: string;
	derivedSqlite: string;
	forceLevel?: DerivedIndexDriverLevel;
}

export interface DerivedIndexWorkerRequest {
	id: number;
	method:
		| "getStatus"
		| "syncIncremental"
		| "searchNodeCandidates"
		| "searchPassageCandidates"
		| "getCachedNodeStates"
		| "upsertNodeStateDelta"
		| "upsertVectors"
		| "getMissingVectorTargets"
		| "getNodeVectors"
		| "rebuildAll"
		| "close";
	payload?: unknown;
}

export interface DerivedIndexWorkerResponse {
	id: number;
	ok: boolean;
	result?: unknown;
	error?: string;
}

async function initDriver(config: DerivedIndexWorkerConfig): Promise<DerivedIndexDriver> {
	if (config.forceLevel === 3) {
		return createFallbackDriver(config.indexDir);
	}

	const sqliteMod = await loadNodeSqlite();
	if (!sqliteMod) {
		return createFallbackDriver(config.indexDir);
	}

	try {
		return createSqliteDriver(sqliteMod, config.derivedSqlite, {
			forceLevel: config.forceLevel === 2 ? 2 : undefined,
		});
	} catch (error) {
		// Contention is transient. Surface it without falling back to a possibly
		// stale/empty Level 3 state, and retry opening on the next request.
		if (isSqliteContentionError(error)) throw error;
		return createFallbackDriver(config.indexDir);
	}
}

const config = (workerData ?? {}) as DerivedIndexWorkerConfig;
let driverPromise: Promise<DerivedIndexDriver> | null = null;
let queue: Promise<void> = Promise.resolve();

function getDriver(): Promise<DerivedIndexDriver> {
	if (!driverPromise) {
		driverPromise = initDriver(config).catch((error) => {
			driverPromise = null;
			throw error;
		});
	}
	return driverPromise;
}

function handleRequest(driver: DerivedIndexDriver, req: DerivedIndexWorkerRequest): unknown {
	switch (req.method) {
		case "getStatus":
			return driver.getStatus();
		case "syncIncremental":
			return driver.syncIncremental(req.payload as DerivedIndexSyncInput);
		case "searchNodeCandidates":
			return driver.searchNodeCandidates(req.payload as NodeCandidateQuery);
		case "searchPassageCandidates":
			return driver.searchPassageCandidates(req.payload as PassageCandidateQuery);
		case "getCachedNodeStates": {
			const p = req.payload as { nodeIds?: ReadonlyArray<string>; courseId?: string } | undefined;
			return driver.getCachedNodeStates(p?.nodeIds, p?.courseId);
		}
		case "upsertNodeStateDelta": {
			if (Array.isArray(req.payload)) {
				return driver.upsertNodeStateDelta(req.payload as ReadonlyArray<DerivedNodeState>);
			}
			const p = req.payload as { states: ReadonlyArray<DerivedNodeState>; courseId?: string };
			return driver.upsertNodeStateDelta(p.states, p.courseId);
		}
		case "upsertVectors":
			return driver.upsertVectors(req.payload as ReadonlyArray<VectorUpsertEntry>);
		case "getNodeVectors": {
			const p = req.payload as { nodeIds?: ReadonlyArray<string> } | undefined;
			return driver.getNodeVectors(p?.nodeIds);
		}
		case "getMissingVectorTargets": {
			const p = req.payload as {
				model: string;
				targetKind?: "node" | "passage";
				limit?: number;
			};
			return driver.getMissingVectorTargets(p.model, p.targetKind, p.limit);
		}
		case "rebuildAll":
			return driver.rebuildAll(req.payload as DerivedIndexRebuildInput);
		case "close":
			driver.close();
			return undefined;
	}
}

if (parentPort) {
	const port = parentPort;
	port.on("message", (msg: DerivedIndexWorkerRequest) => {
		queue = queue.then(async () => {
			try {
				const driver = await getDriver();
				const result = handleRequest(driver, msg);
				const response: DerivedIndexWorkerResponse = {
					id: msg.id,
					ok: true,
					result,
				};
				port.postMessage(response);
				if (msg.method === "close") {
					port.close();
				}
			} catch (error) {
				const response: DerivedIndexWorkerResponse = {
					id: msg.id,
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				};
				port.postMessage(response);
			}
		});
	});
}
