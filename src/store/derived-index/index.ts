/**
 * Worker-backed `DerivedIndexPort` facade (`src/store/derived-index/index.ts`).
 *
 * Every public method executes off the main Next.js event loop inside a
 * dedicated `node:worker_threads` Worker and returns a `Promise`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { INDEX_FILES } from "../../../config.ts";
import type { DerivedNodeState } from "../../core/contracts/epistemic.ts";
import type {
	DerivedIndexDriverLevel,
	DerivedIndexPort,
	DerivedIndexRebuildInput,
	DerivedIndexStatus,
	DerivedIndexSyncInput,
	DerivedIndexSyncResult,
	NodeCandidateHit,
	NodeCandidateQuery,
	PassageCandidateHit,
	PassageCandidateQuery,
	VectorTargetRecord,
	VectorUpsertEntry,
} from "../../core/ports.ts";
import type {
	DerivedIndexWorkerConfig,
	DerivedIndexWorkerRequest,
	DerivedIndexWorkerResponse,
} from "./worker.ts";

export interface DerivedIndexOptions {
	indexDir?: string;
	derivedSqlite?: string;
	forceLevel?: DerivedIndexDriverLevel;
}

interface PendingCall {
	resolve: (value: unknown) => void;
	reject: (reason: Error) => void;
}

/**
 * Resolves the worker entry on disk.
 *
 * The worker MUST load from a real file inside a `"type": "module"` scope.
 * Turbopack's `new URL("./worker.ts", import.meta.url)` asset lands under the
 * build's `server/assets` directory, whose generated `.next/package.json` is
 * `{"type":"commonjs"}` — Node then parses the `.ts` as CommonJS and every
 * `import` throws "Cannot use import statement outside a module" (verified in
 * packaged and dev builds, 2026-12-11). The asset copy also omits the worker's
 * value-imported siblings. The source tree is shipped into the standalone
 * payload (`outputFileTracingIncludes` in next.config.ts) and sits next to the
 * repo root in dev/`next start` and next to `server.js` in the desktop shell,
 * so the on-disk source wins; the asset stays a last-resort fallback.
 */
function resolveWorkerPath(): string {
	const sourceCandidate = path.join(
		/* turbopackIgnore: true */ process.cwd(),
		"src",
		"store",
		"derived-index",
		"worker.ts",
	);
	if (fs.existsSync(/* turbopackIgnore: true */ sourceCandidate)) {
		return sourceCandidate;
	}
	try {
		const candidate = fileURLToPath(new URL("./worker.ts", import.meta.url));
		if (fs.existsSync(/* turbopackIgnore: true */ candidate)) {
			return candidate;
		}
	} catch {
		// Fall through to the source path so the Worker error names it.
	}
	return sourceCandidate;
}

/**
 * Creates a `DerivedIndexPort` instance backed by a dedicated `worker_threads` worker.
 */
export function createDerivedIndex(options: DerivedIndexOptions = {}): DerivedIndexPort {
	const indexDir = options.indexDir ?? INDEX_FILES.indexDir;
	const derivedSqlite =
		options.derivedSqlite ??
		(options.indexDir
			? path.join(/* turbopackIgnore: true */ options.indexDir, "derived.sqlite")
			: INDEX_FILES.derivedSqlite);

	const workerConfig: DerivedIndexWorkerConfig = {
		indexDir,
		derivedSqlite,
		forceLevel: options.forceLevel,
	};

	let worker: Worker | null = null;
	let nextRequestId = 1;
	const pending = new Map<number, PendingCall>();

	function rejectAllPending(error: Error): void {
		for (const call of pending.values()) {
			call.reject(error);
		}
		pending.clear();
	}

	function ensureWorker(): Worker {
		if (worker) return worker;
		const workerPath = resolveWorkerPath();
		const spawned = new Worker(workerPath, {
			workerData: workerConfig,
			execArgv: [],
		});
		spawned.on("message", (msg: DerivedIndexWorkerResponse) => {
			const call = pending.get(msg.id);
			if (!call) return;
			pending.delete(msg.id);
			if (pending.size === 0) spawned.unref();
			if (msg.ok) {
				call.resolve(msg.result);
			} else {
				call.reject(new Error(msg.error ?? "DerivedIndex worker error"));
			}
		});
		spawned.on("error", (err) => {
			if (worker === spawned) worker = null;
			rejectAllPending(err instanceof Error ? err : new Error(String(err)));
		});
		spawned.on("exit", (code) => {
			if (worker === spawned) worker = null;
			if (pending.size > 0) {
				rejectAllPending(new Error(`DerivedIndex worker exited unexpectedly with code ${code}`));
			}
		});
		spawned.unref();
		worker = spawned;
		return spawned;
	}

	function invoke<T>(method: DerivedIndexWorkerRequest["method"], payload?: unknown): Promise<T> {
		const activeWorker = ensureWorker();
		const id = nextRequestId++;
		return new Promise<T>((resolve, reject) => {
			pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
			});
			activeWorker.ref();
			const request: DerivedIndexWorkerRequest = { id, method, payload };
			activeWorker.postMessage(request);
		});
	}

	return {
		getStatus(): Promise<DerivedIndexStatus> {
			return invoke("getStatus");
		},

		syncIncremental(input: DerivedIndexSyncInput): Promise<DerivedIndexSyncResult> {
			return invoke("syncIncremental", input);
		},

		searchNodeCandidates(query: NodeCandidateQuery): Promise<NodeCandidateHit[]> {
			return invoke("searchNodeCandidates", query);
		},

		searchPassageCandidates(query: PassageCandidateQuery): Promise<PassageCandidateHit[]> {
			return invoke("searchPassageCandidates", query);
		},

		getCachedNodeStates(nodeIds?: ReadonlyArray<string>, courseId?: string): Promise<Record<string, DerivedNodeState>> {
			return invoke("getCachedNodeStates", { nodeIds, courseId });
		},

		upsertNodeStateDelta(states: ReadonlyArray<DerivedNodeState>, courseId?: string): Promise<number> {
			return invoke("upsertNodeStateDelta", { states, courseId });
		},

		upsertVectors(entries: ReadonlyArray<VectorUpsertEntry>): Promise<number> {
			return invoke("upsertVectors", entries);
		},

		getNodeVectors(nodeIds?: ReadonlyArray<string>): Promise<Record<string, Float32Array>> {
			return invoke("getNodeVectors", { nodeIds });
		},

		getMissingVectorTargets(
			model: string,
			targetKind?: "node" | "passage",
			limit?: number,
		): Promise<VectorTargetRecord[]> {
			return invoke("getMissingVectorTargets", { model, targetKind, limit });
		},

		rebuildAll(input: DerivedIndexRebuildInput): Promise<DerivedIndexStatus> {
			return invoke("rebuildAll", input);
		},

		async close(): Promise<void> {
			const active = worker;
			if (!active) return;
			try {
				await invoke<void>("close");
			} catch {
				// Ignore errors while tearing down worker.
			} finally {
				worker = null;
				await active.terminate().catch(() => undefined);
			}
		},
	};
}

export const derivedIndex: DerivedIndexPort = createDerivedIndex();
