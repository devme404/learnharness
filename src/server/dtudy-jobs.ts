/**
 * Dtudy job extensions seam (thin layer): maintenance background job runners
 * (chapter_materialize, consolidation_batch, llama_embed_batch,
 * drill_precompile), shared worker-request admission, lightweight job
 * projections, and the single-scan stored-job listing helper. Upstream
 * `jobs.ts` keeps the wake pipeline and re-exports these seams.
 */

import type { JobRecord, NaturalChapter } from "../core/contracts.ts";
import type {
	CurriculumStore,
	DerivedIndexPort,
	DrillBankStore,
	EmbeddingClientPort,
	EpistemicStore,
	HypergraphStore,
	LabRunnerPort,
} from "../core/ports.ts";
import {
	materializeNaturalChapter,
	runNightConsolidationBatch,
	runNightLlamaEmbedBatch,
	type ChapterMaterializeDeps,
	type ChapterMaterializeResult,
	type MaterialRevalidateFn,
	type NightConsolidationDeps,
	type NightConsolidationResult,
	type NightLlamaEmbedResult,
	type NodeLockChecker,
} from "../agent/consolidation/index.ts";
import type {
	MaterialExtractionSource,
	MaterialSelectionRef,
} from "../core/contracts/materials.ts";
import {
	compileMicroDrillsBatch,
	type CompileMicroDrillsBatchInput,
	type CompileMicroDrillsBatchResult,
} from "../agent/drill-compiler/index.ts";
import {
	stores,
	effectiveSettings,
	withLedgerWriteLock,
	activeLockRegistry,
} from "./stores.ts";

// ─── read projections ────────────────────────────────────────────────────────

/** Lightweight job projection for frequent built-in UI polls. Omitted fields
 *  (top-level input/result, plugin.input, usage.calls) are the large or
 *  private payloads the built-in cards never read; status/activity/error/
 *  metadata/last-step totals stay intact. Default API responses remain full. */
export function projectJobSummary(job: JobRecord): JobRecord {
  const { input: _input, result: _result, plugin, usage, ...rest } = job;
  const summary: JobRecord = { ...rest };
  if (plugin) {
    const { input: _pluginInput, ...pluginRest } = plugin;
    summary.plugin = pluginRest;
  }
  if (usage) {
    const { calls: _calls, ...usageRest } = usage;
    summary.usage = usageRest;
  }
  return summary;
}

/** Every stored job across all chats in one directory scan when the adapter
 *  supports it; injected/legacy test stores fall back to per-chat listing. */
export function listAllStoredJobs(): JobRecord[] {
  const store = stores.jobStore;
  const listAll = (store as { listAllJobs?: () => JobRecord[] }).listAllJobs;
  if (typeof listAll === "function") return listAll.call(store);
  return stores.chatStore.listChats().flatMap((chat) => store.listJobs(chat.id));
}

// ─── Background maintenance jobs (Cognitive Harness 2.0, §7.1) ───────────────

export type MaintenanceJobKind =
  | "chapter_materialize"
  | "consolidation_batch"
  | "drill_precompile"
  | "llama_embed_batch";

const WORKER_POOL_KEY = Symbol.for("lh.worker-request-admission.pool.v1");

interface WorkerAdmissionWaiter {
  state: "queued" | "active" | "cancelled";
  grant: (release: () => void) => void;
  release?: () => void;
}

interface WorkerAdmissionPool {
  getLimit: () => number;
  limit: number;
  active: number;
  queue: WorkerAdmissionWaiter[];
}

function getWorkerAdmissionPool(): WorkerAdmissionPool {
  const g = globalThis as typeof globalThis & {
    [WORKER_POOL_KEY]?: WorkerAdmissionPool;
  };
  if (!g[WORKER_POOL_KEY]) {
    const getLimit = () => effectiveSettings().agent.workerRequestConcurrency;
    let initial = 8;
    try {
      const v = getLimit();
      if (Number.isSafeInteger(v) && v > 0) initial = v;
    } catch {
      // Fall back to default concurrency limit when settings are unavailable.
    }
    g[WORKER_POOL_KEY] = { getLimit, limit: initial, active: 0, queue: [] };
  }
  return g[WORKER_POOL_KEY]!;
}

function drainWorkerAdmissionPool(pool: WorkerAdmissionPool): void {
  while (pool.active < pool.limit && pool.queue.length > 0) {
    const waiter = pool.queue.shift()!;
    if (waiter.state !== "queued") continue;
    waiter.state = "active";
    pool.active++;
    let released = false;
    const release = (waiter.release = () => {
      if (released) return;
      released = true;
      waiter.state = "cancelled";
      pool.active--;
      drainWorkerAdmissionPool(pool);
    });
    queueMicrotask(() => waiter.grant(release));
  }
}

/**
 * Acquires a concurrency permit from the shared global `workerRequestConcurrency`
 * pool (`Symbol.for("lh.worker-request-admission.pool.v1")`), executes `task`,
 * and guarantees release on completion, throw, or abort.
 */
export async function admitWorkerRequest<T>(
  task: () => Promise<T> | T,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new DOMException("Maintenance worker request aborted", "AbortError");
  }

  const pool = getWorkerAdmissionPool();
  const release = await new Promise<() => void>((resolve, reject) => {
    let settled = false;
    const waiter: WorkerAdmissionWaiter = {
      state: "queued",
      grant: (rel) => {
        signal?.removeEventListener("abort", onAbort);
        if (settled || signal?.aborted) {
          rel();
          if (!settled) {
            settled = true;
            reject(
              new DOMException(
                "Maintenance worker request aborted",
                "AbortError",
              ),
            );
          }
          return;
        }
        settled = true;
        resolve(rel);
      },
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (waiter.state === "active") {
        waiter.release?.();
      } else if (waiter.state === "queued") {
        waiter.state = "cancelled";
        const idx = pool.queue.indexOf(waiter);
        if (idx >= 0) pool.queue.splice(idx, 1);
      }
      reject(
        new DOMException("Maintenance worker request aborted", "AbortError"),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pool.queue.push(waiter);
    drainWorkerAdmissionPool(pool);
  });

  try {
    return await task();
  } finally {
    release();
  }
}

export interface ChapterMaterializeJobPayload {
  chapter: NaturalChapter;
  sourceText: string;
  extractFn: ChapterMaterializeDeps["extractFn"];
  candidateLimit?: number;
  provenanceChatId?: string;
  provenanceMessageId?: string;
  nowIso?: () => string;
  /** Immutable verified source reference; present for material extraction. */
  materialSource?: MaterialExtractionSource;
  /** Optional raw selection (direct dispatch/test seam); resolved server-side. */
  material?: MaterialSelectionRef & { courseId: string };
  /** Re-verification callback; defaults to the controlled material resolver. */
  revalidateMaterial?: MaterialRevalidateFn;
}

export interface ConsolidationBatchJobPayload {
  proposeFn?: NightConsolidationDeps["proposeFn"];
  skipCandidateDiscovery?: boolean;
  proposals?: NightConsolidationDeps["proposals"];
  passages?: NightConsolidationDeps["passages"];
  vectors?: NightConsolidationDeps["vectors"];
  watermarks?: NightConsolidationDeps["watermarks"];
  nowIso?: () => string;
  nowMs?: number;
}

export type DrillPrecompileJobPayload = Omit<
  CompileMicroDrillsBatchInput,
  "runner" | "store"
> & {
  runner?: LabRunnerPort;
  store?: DrillBankStore;
};

export interface LlamaEmbedBatchJobPayload {
  model?: string;
  targetKind?: "node" | "passage";
  limit?: number;
  batchSize?: number;
}

export interface MaintenanceJobPayloadMap {
  chapter_materialize: ChapterMaterializeJobPayload;
  consolidation_batch: ConsolidationBatchJobPayload;
  drill_precompile: DrillPrecompileJobPayload;
  llama_embed_batch: LlamaEmbedBatchJobPayload;
}

export interface MaintenanceJobResultMap {
  chapter_materialize: ChapterMaterializeResult;
  consolidation_batch: NightConsolidationResult;
  drill_precompile: CompileMicroDrillsBatchResult;
  llama_embed_batch: NightLlamaEmbedResult;
}

export interface MaintenanceJobDeps {
  hypergraphStore?: HypergraphStore;
  epistemicStore?: EpistemicStore;
  curriculumStore?: CurriculumStore;
  drillBankStore?: DrillBankStore;
  derivedIndex?: DerivedIndexPort;
  labRunner?: LabRunnerPort;
  embeddingClient?: EmbeddingClientPort;
  activeLockRegistry?: NodeLockChecker;
  writeLock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
  signal?: AbortSignal;
}

/**
 * Dispatches one of the 4 Cognitive Harness 2.0 background maintenance jobs
 * (`chapter_materialize`, `consolidation_batch`, `drill_precompile`,
 * `llama_embed_batch`) through the shared `admitWorkerRequest` /
 * `workerRequestConcurrency` semaphore pool.
 */
export async function dispatchMaintenanceJob<K extends MaintenanceJobKind>(
  kind: K,
  payload: MaintenanceJobPayloadMap[K],
  deps: MaintenanceJobDeps = {},
): Promise<MaintenanceJobResultMap[K]> {
  return admitWorkerRequest(async () => {
    switch (kind) {
      case "chapter_materialize": {
        const p = payload as ChapterMaterializeJobPayload;
        let sourceText = p.sourceText;
        let materialSource = p.materialSource;
        let revalidateMaterial = p.revalidateMaterial;
        if (p.material) {
          const materials = await import("./course-materials.ts");
          const snapshot = await materials.resolveMaterialSelection(
            p.material.courseId,
            p.material,
          );
          sourceText = snapshot.text;
          materialSource = materials.buildMaterialExtractionSource(
            p.material.courseId,
            p.chapter.chapterId,
            snapshot,
          );
          revalidateMaterial ??= materials.revalidateMaterialExtractionSource;
        }
        if (!materialSource && p.provenanceChatId?.startsWith("material:")) {
          return {
            materialized: false,
            stale: true,
            staleCode: "material_changed",
            staleReason:
              "This old material extraction lacks a verifiable source version; select the passage again.",
            chapterId: p.chapter.chapterId,
            status: p.chapter.materializationStatus,
            candidateHitCount: 0,
            addedNodeIds: [],
            linkedNodeIds: [],
            addedChainIds: [],
            addedCrossEdgeIds: [],
            violations: [],
          } as unknown as MaintenanceJobResultMap[K];
        }
        if (
          materialSource &&
          (materialSource.courseId !== p.chapter.courseId ||
            materialSource.chapterId !== p.chapter.chapterId)
        ) {
          return {
            materialized: false,
            stale: true,
            staleCode: "material_changed",
            staleReason:
              "The selected material belongs to a different course/chapter; select the passage again.",
            chapterId: p.chapter.chapterId,
            status: p.chapter.materializationStatus,
            candidateHitCount: 0,
            addedNodeIds: [],
            linkedNodeIds: [],
            addedChainIds: [],
            addedCrossEdgeIds: [],
            violations: [],
          } as unknown as MaintenanceJobResultMap[K];
        }
        if (materialSource) {
          revalidateMaterial ??= async (ref) => {
            const materials = await import("./course-materials.ts");
            return materials.revalidateMaterialExtractionSource(ref);
          };
          const check = await revalidateMaterial(materialSource);
          if (check.status !== "ok") {
            return {
              materialized: false,
              stale: true,
              staleCode:
                check.status === "unavailable"
                  ? "material_unavailable"
                  : "material_changed",
              ...(check.reason ? { staleReason: check.reason } : {}),
              chapterId: p.chapter.chapterId,
              status: p.chapter.materializationStatus,
              candidateHitCount: 0,
              addedNodeIds: [],
              linkedNodeIds: [],
              addedChainIds: [],
              addedCrossEdgeIds: [],
              violations: [],
            } as unknown as MaintenanceJobResultMap[K];
          }
          if (check.text !== undefined && check.text !== sourceText) {
            sourceText = check.text;
          }
        }
        return (await materializeNaturalChapter(
          {
            hypergraphStore: deps.hypergraphStore ?? stores.graphStore,
            curriculumStore: deps.curriculumStore ?? stores.curriculumStore,
            derivedIndex: deps.derivedIndex ?? stores.derivedIndex,
            epistemicStore: deps.epistemicStore ?? stores.epistemicStore,
            extractFn: p.extractFn,
            writeLock: deps.writeLock ?? withLedgerWriteLock,
            candidateLimit: p.candidateLimit,
            provenanceChatId: p.provenanceChatId,
            nowIso: p.nowIso,
            ...(materialSource ? { materialSource } : {}),
            ...(revalidateMaterial ? { revalidateMaterial } : {}),
          },
          p.chapter,
          sourceText,
        )) as MaintenanceJobResultMap[K];
      }
      case "consolidation_batch": {
        const p = payload as ConsolidationBatchJobPayload;
        return (await runNightConsolidationBatch({
          hypergraphStore: deps.hypergraphStore ?? stores.graphStore,
          epistemicStore: deps.epistemicStore ?? stores.epistemicStore,
          derivedIndex: deps.derivedIndex ?? stores.derivedIndex,
          activeLockRegistry: deps.activeLockRegistry ?? activeLockRegistry,
          writeLock: deps.writeLock ?? withLedgerWriteLock,
          proposeFn: p.proposeFn,
          skipCandidateDiscovery: p.skipCandidateDiscovery,
          proposals: p.proposals,
          passages: p.passages,
          vectors: p.vectors,
          watermarks: p.watermarks,
          nowIso: p.nowIso,
          nowMs: p.nowMs,
        })) as MaintenanceJobResultMap[K];
      }
      case "drill_precompile": {
        const p = payload as DrillPrecompileJobPayload;
        return (await compileMicroDrillsBatch({
          ...p,
          runner: p.runner ?? deps.labRunner ?? stores.labRunner,
          store: p.store ?? deps.drillBankStore ?? stores.drillBankStore,
          signal: p.signal ?? deps.signal,
        })) as MaintenanceJobResultMap[K];
      }
      case "llama_embed_batch": {
        const p = payload as LlamaEmbedBatchJobPayload;
        return (await runNightLlamaEmbedBatch({
          derivedIndex: deps.derivedIndex ?? stores.derivedIndex,
          embeddingClient: deps.embeddingClient ?? stores.llamaEmbedClient,
          model: p.model,
          targetKind: p.targetKind,
          limit: p.limit,
          batchSize: p.batchSize,
          signal: deps.signal,
        })) as MaintenanceJobResultMap[K];
      }
    }
  }, deps.signal);
}
