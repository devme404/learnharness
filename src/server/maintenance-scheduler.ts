/**
 * Background Maintenance Scheduler, Drill Bank Service & Chapter Materialization
 * Orchestrator (Cognitive Harness 2.0, §7.1 & Wave 5A).
 *
 * Manages:
 *  1. Process-global night maintenance scheduler singleton (`Symbol.for("lh.maintenance.scheduler.v1")`)
 *     persisting config and last-run records to `<LH_DATA_DIR>/maintenance-state.json`.
 *  2. Unified `runMaintenanceTask()` dispatch for `llama_embed_batch`,
 *     `consolidation_batch`, `chapter_materialize`, `drill_precompile`,
 *     `reconcile_epistemic`, and `migrate_v1`.
 *  3. `tickNightMaintenance()` checking window, daily deduplication, and
 *     `activeLockRegistry` before dispatching nightly embed + consolidation.
 *  4. Server-side Q6 drill listing and deterministic 0-LLM grading helpers
 *     for `app/api/drills/route.ts`.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS, isBuildInert } from "../../config.ts";
import type { NaturalChapter } from "../core/contracts/curriculum.ts";
import type {
  DerivedNodeState,
  EpistemicEvent,
} from "../core/contracts/epistemic.ts";
import type { CompiledDrillItem } from "../core/contracts/lab.ts";
import { applyIncrementalEvent } from "../core/epistemic/incremental.ts";
import { replayEpistemicState } from "../core/epistemic/replay.ts";
import { VERIFIED_DRILL_EVENT_ID_PREFIX } from "../core/epistemic/evidence.ts";
import { emit } from "../core/events.ts";
import { resolveTombstoneChain } from "../core/hypergraph/tombstones.ts";
import type {
  ChapterExtractionPromptInput,
  ChapterExtractionProposal,
  ChapterExtractFn,
  MaterialRevalidateFn,
  ProposedScopedNodeInput,
} from "../agent/consolidation/chapter-materialize.ts";
import {
  buildConsolidationPrompt,
  parseConsolidationProposalOutput,
  type ConsolidationProposeFn,
} from "../agent/consolidation/night-consolidate.ts";
import {
  buildDeterministicDrillCandidates,
  buildStrongDrillGenerationPrompt,
  normalizeGeneratedDrillCandidates,
  type DrillCandidate,
  type DrillCompilationTarget,
  type DrillGenerateFn,
} from "../agent/drill-compiler/index.ts";
import {
  buildSemanticDrillGradingPrompt,
  parseSemanticDrillGrade,
  type SemanticDrillGradeFn,
  type SemanticDrillGradeRequest,
} from "../agent/drill-compiler/grader.ts";
import { piEngineForSpec } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import type { EmbeddingClientPort } from "../core/ports.ts";
import {
  createLlamaEmbedClient,
  detectLocalLlamaEnvironment,
  type LlamaDetectedEnvironment,
  type LlamaEmbedConfig,
  type LlamaEmbedMode,
} from "../store/llama-embed.ts";
import {
  removeLeftoverTemps,
  writeFileAtomicSync,
} from "../store/atomic-write.ts";
import { reconcilePendingEpistemicSync } from "./epistemic-sync.ts";
import { dispatchMaintenanceJob } from "./jobs.ts";
import {
  MAINTENANCE_ERROR_MAX_BYTES,
  isLlamaEmbedMode,
  loadMaintenanceStateFile,
  sanitizeConfig,
  sanitizeLastRuns,
  sanitizeLlamaConfig,
  serializeMaintenanceState,
  summarizeMaintenanceResult,
  truncateUtf8Bytes,
  type MaintenanceConfig,
  type MaintenanceLastRunEntry,
  type MaintenanceTaskKind,
} from "./maintenance-state.ts";
import {
  buildMaterialExtractionSource,
  MaterialError,
  resolveMaterialSelection,
  revalidateMaterialExtractionSource,
} from "./course-materials.ts";
import type {
  MaterialExtractionSource,
  MaterialSelectionRef,
} from "../core/contracts/materials.ts";
import { migrateLegacyGraphAndFlashcards } from "./migration-v1.ts";
import {
  activeLockRegistry,
  effectiveSettings,
  stores,
  withLedgerWriteLock,
} from "./stores.ts";

export type {
  LlamaDetectedEnvironment,
  LlamaEmbedConfig,
  LlamaEmbedMode,
};
export type {
  MaintenanceConfig,
  MaintenanceLastRunEntry,
  MaintenanceTaskKind,
};

export interface LlamaResolvedTargets {
  mode: LlamaEmbedMode;
  endpointUrl: string | null;
  binaryPath: string | null;
  modelPath: string | null;
}

export type MaintenanceConfigPatch = Omit<
  Partial<MaintenanceConfig>,
  "llamaEmbed"
> & {
  llamaEmbed?: Partial<LlamaEmbedConfig>;
};

export interface MaintenanceStatus {
  config: MaintenanceConfig;
  runningKind: MaintenanceTaskKind | null;
  lastRuns: Partial<Record<MaintenanceTaskKind, MaintenanceLastRunEntry>>;
  drillCount: number;
  unmaterializedChapters: number;
  llamaConfigured: boolean;
  llamaDetected: LlamaDetectedEnvironment;
  llamaResolved: LlamaResolvedTargets;
}

export interface TestLlamaConnectionResult {
  ok: true;
  dimensions: number;
  latencyMs: number;
  resolved: LlamaResolvedTargets;
}

export interface MaintenanceRunOptions {
  /** Return the fixed scalar summary instead of the full task result and skip
   *  expensive candidate discovery when no proposal consumer needs it. */
  summary?: boolean;
}

export type RunMaintenanceTaskInput = (
  | {
      kind: "llama_embed_batch";
      model?: string;
      targetKind?: "node" | "passage";
      limit?: number;
      batchSize?: number;
    }
  | {
      kind: "consolidation_batch";
      nowIso?: string;
      nowMs?: number;
      deterministic?: boolean;
      proposeFn?: ConsolidationProposeFn;
    }
  | {
      kind: "chapter_materialize";
      chapterId: string;
      sourceText: string;
      deterministic?: boolean;
      candidateLimit?: number;
      /** A server-verified passage. Mutually exclusive with manual sourceText. */
      material?: MaterialSelectionRef & { courseId: string };
      /** Immutable verified source reference carried by the task. */
      materialSource?: MaterialExtractionSource;
      /** Revalidation callback override (direct test/worker seam). */
      revalidateMaterial?: MaterialRevalidateFn;
      /** Extract callback override (direct test seam; HTTP cannot supply it). */
      extractFn?: ChapterExtractFn;
    }
  | {
      kind: "drill_precompile";
      targets?: DrillCompilationTarget[];
      courseId?: string;
      nodeIds?: string[];
      deterministic?: boolean;
    }
  | {
      kind: "reconcile_epistemic";
      sinceIso?: string;
      chatIds?: string[];
    }
  | {
      kind: "migrate_v1";
    }
) & MaintenanceRunOptions;

export interface NightTickResult {
  ran: boolean;
  reason?: string;
  embedResult?: unknown;
  consolidationResult?: unknown;
}

export class MaintenanceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "maintenance_error") {
    super(message);
    this.name = "MaintenanceError";
    this.status = status;
    this.code = code;
  }
}

interface SchedulerSingleton {
  loadedFromDir?: string;
  config: MaintenanceConfig;
  runningKind: MaintenanceTaskKind | null;
  lastRuns: Partial<Record<MaintenanceTaskKind, MaintenanceLastRunEntry>>;
  lastNightRunDate?: string;
  timer?: ReturnType<typeof setInterval>;
}

const SCHEDULER_KEY = Symbol.for("lh.maintenance.scheduler.v1");
const TICK_INTERVAL_MS = 15 * 60_000;

function stateFilePath(): string {
  return path.join(
    /* turbopackIgnore: true */ PATHS.data,
    "maintenance-state.json",
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function resolveEffectiveLlamaConfig(
  config?: LlamaEmbedConfig,
): LlamaEmbedConfig {
  return sanitizeLlamaConfig(config);
}

function validateLlamaConfigPatch(raw: unknown): void {
  if (!isRecord(raw)) {
    throw new MaintenanceError(
      "llamaEmbed must be a JSON object",
      400,
      "invalid_config",
    );
  }
  if (raw.mode !== undefined && !isLlamaEmbedMode(raw.mode)) {
    throw new MaintenanceError(
      "llamaEmbed.mode must be 'auto', 'managed', or 'endpoint'",
      400,
      "invalid_config",
    );
  }
  if (raw.endpointUrl !== undefined) {
    if (typeof raw.endpointUrl !== "string") {
      throw new MaintenanceError(
        "llamaEmbed.endpointUrl must be a string",
        400,
        "invalid_config",
      );
    }
    const trimmed = raw.endpointUrl.trim();
    if (trimmed.length > 0) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new MaintenanceError(
          "llamaEmbed.endpointUrl must be a valid http(s) URL",
          400,
          "invalid_config",
        );
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new MaintenanceError(
          "llamaEmbed.endpointUrl must use http or https protocol",
          400,
          "invalid_config",
        );
      }
    }
  }
  if (
    raw.serverBinaryPath !== undefined &&
    typeof raw.serverBinaryPath !== "string"
  ) {
    throw new MaintenanceError(
      "llamaEmbed.serverBinaryPath must be a string",
      400,
      "invalid_config",
    );
  }
  if (raw.modelPath !== undefined && typeof raw.modelPath !== "string") {
    throw new MaintenanceError(
      "llamaEmbed.modelPath must be a string",
      400,
      "invalid_config",
    );
  }
  if (
    raw.extraArgs !== undefined &&
    (!Array.isArray(raw.extraArgs) ||
      raw.extraArgs.some((x) => typeof x !== "string"))
  ) {
    throw new MaintenanceError(
      "llamaEmbed.extraArgs must be an array of strings",
      400,
      "invalid_config",
    );
  }
  if (
    raw.batchSize !== undefined &&
    (typeof raw.batchSize !== "number" ||
      !Number.isInteger(raw.batchSize) ||
      raw.batchSize < 1 ||
      raw.batchSize > 512)
  ) {
    throw new MaintenanceError(
      "llamaEmbed.batchSize must be an integer between 1 and 512",
      400,
      "invalid_config",
    );
  }
}

function persistState(s: SchedulerSingleton): void {
  const file = stateFilePath();
  fs.mkdirSync(path.dirname(/* turbopackIgnore: true */ file), {
    recursive: true,
  });
  const text = serializeMaintenanceState({
    config: s.config,
    lastRuns: s.lastRuns,
    ...(s.lastNightRunDate ? { lastNightRunDate: s.lastNightRunDate } : {}),
  });
  writeFileAtomicSync(file, text);
  removeLeftoverTemps(file);
}

function getScheduler(): SchedulerSingleton {
  const g = globalThis as typeof globalThis & {
    [SCHEDULER_KEY]?: SchedulerSingleton;
  };
  if (!g[SCHEDULER_KEY]) {
    const persisted = loadMaintenanceStateFile(stateFilePath(), {
      apply: true,
    });
    g[SCHEDULER_KEY] = {
      loadedFromDir: PATHS.data,
      config: persisted.state.config,
      runningKind: null,
      lastRuns: persisted.state.lastRuns,
      lastNightRunDate: persisted.state.lastNightRunDate,
    };
  } else if (g[SCHEDULER_KEY].loadedFromDir !== PATHS.data) {
    const persisted = loadMaintenanceStateFile(stateFilePath(), {
      apply: true,
    });
    g[SCHEDULER_KEY].loadedFromDir = PATHS.data;
    g[SCHEDULER_KEY].config = persisted.state.config;
    g[SCHEDULER_KEY].lastRuns = persisted.state.lastRuns;
    g[SCHEDULER_KEY].lastNightRunDate = persisted.state.lastNightRunDate;
  }
  return g[SCHEDULER_KEY]!;
}

/**
 * Starts the periodic night-window polling timer unless `NODE_ENV === "test"`.
 * All intervals are `.unref()`ed so they never block process shutdown.
 */
export function startMaintenanceScheduler(): void {
  if (process.env.NODE_ENV === "test" || isBuildInert()) return;
  const s = getScheduler();
  if (s.timer) return;
  const timer = setInterval(() => {
    void tickNightMaintenance().catch((err) => {
      console.error("[maintenance-scheduler] night tick failed:", err);
    });
  }, TICK_INTERVAL_MS);
  timer.unref?.();
  s.timer = timer;
}

export function stopMaintenanceScheduler(): void {
  const s = getScheduler();
  if (s.timer) {
    clearInterval(s.timer);
    s.timer = undefined;
  }
}

function toSnakeCase(raw: string, fallback: string): string {
  const cleaned = raw
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

export function buildDeterministicChapterExtractor(
  chapter: NaturalChapter,
): ChapterExtractFn {
  return (input: ChapterExtractionPromptInput): ChapterExtractionProposal => {
    const existingByKey = new Map<string, string>();
    const existingByName = new Map<string, string>();
    for (const ctx of input.existingCandidates) {
      if (!ctx.node) continue;
      existingByKey.set(
        toSnakeCase(ctx.node.canonicalKey, ctx.node.id),
        ctx.node.id,
      );
      existingByName.set(ctx.node.name.trim().toLowerCase(), ctx.node.id);
    }

    const rawLines = input.sourceText
      .split(/\r?\n/)
      .map((line) =>
        line
          .replace(/^#{1,6}\s+/, "")
          .replace(/^[-*•]\s+/, "")
          .trim(),
      )
      .filter((line) => line.length >= 4);

    const segments =
      rawLines.length > 0
        ? rawLines
        : input.sourceText
            .split(/[.!?。！？]+/)
            .map((s) => s.trim())
            .filter((s) => s.length >= 4);

    const items = (segments.length > 0 ? segments : [chapter.title]).slice(
      0,
      12,
    );
    const seenKeys = new Set<string>();
    const nodes: ProposedScopedNodeInput[] = [];
    const bearerEntity = toSnakeCase(chapter.title, "chapter_concept");

    for (let i = 0; i < items.length; i++) {
      const segment = items[i]!;
      const colonIdx = segment.search(/[:：—]/);
      const rawName =
        colonIdx > 2 && colonIdx < 80
          ? segment.slice(0, colonIdx).trim()
          : segment.slice(0, 72).trim();
      const name = rawName || `${chapter.title} Concept ${i + 1}`;
      const canonicalKey = toSnakeCase(
        name,
        `ch_${chapter.chapterId}_${i + 1}`,
      );
      if (seenKeys.has(canonicalKey)) continue;
      seenKeys.add(canonicalKey);

      const linkToNodeId =
        existingByKey.get(canonicalKey) ??
        existingByName.get(name.trim().toLowerCase());

      nodes.push({
        localId: `p_${i + 1}`,
        ...(linkToNodeId ? { linkToNodeId } : {}),
        canonicalKey,
        name,
        statement: segment,
        courseIds: [chapter.courseId],
        nodeRole: "concept",
        bearer: { kind: "other", entity: bearerEntity },
        regime: [],
        corePolarity: "positive",
        kliType: "principle",
        surfaceTerms: [{ term: name, lang: "en", courseId: chapter.courseId }],
      });
    }

    return { nodes };
  };
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match && match[1] !== undefined ? match[1].trim() : trimmed;
}

/** The chapter-materialization contract (owner decision, 2026-12-13): a
 *  chapter is 4–7 teachable concept units wired by real prerequisite
 *  chains — never one node per symbol line, never a chainless pile. */
export const CHAPTER_EXTRACTOR_SYSTEM_PROMPT = [
  "You extract canonical English knowledge-graph propositions as strict JSON only. No markdown commentary outside JSON.",
  "Granularity: emit 4 to 7 cohesive core concept nodes for the whole chapter, aligned with its key points. Merge tightly related definitions, parameters, and formulas into ONE teachable unit (amplitude, angular frequency, period, and phase belong to one node, not four).",
  'Conciseness: each `statement` must be 1–2 crisp, self-contained sentences (target ≤ 300 chars) — never multi-paragraph lecturing.',
  'Dependencies: fill `chains` with the prerequisite/derivation relations among this chapter\'s nodes and, where real, toward existing candidate nodes. Cross-chapter premises must only reference earlier prerequisite chapters, never later chapters. Use localId values or existing node ids, form an acyclic DAG (never a self-loop or cycle), and return `"chains": []` only when the chapter really teaches a single isolated idea.',
  'Allowed `kliType` values: "fact", "procedure", "principle", "strategy".',
  'Allowed `bearer.kind` values: "abstract_formal", "physical_device", "software_system", "social_economic_entity", "biological_system", "other". Classify accurately — never default everything to "other".',
  'Include `repTags` as lowercase snake_case representation tags (e.g. ["symbolic", "verbal"], "graphical", "diagrammatic").',
  'corePolarity must be a short English polarity token ("positive", "negative", "neutral", or a short snake_case label) — never a full statement.',
  'When the source text carries Chinese titles or key points, copy the matching Chinese terms into surfaceTerms with lang "zh".',
].join("\n");

export function buildChapterExtractionPrompt(
  input: ChapterExtractionPromptInput,
): string {
  const existingSummary = input.existingCandidates
    .filter((c) => c.node)
    .map((c) => ({
      id: c.node!.id,
      canonicalKey: c.node!.canonicalKey,
      name: c.node!.name,
      statement: c.node!.statement,
      bearer: c.node!.bearer,
    }));

  return [
    `Chapter: ${input.chapter.title} (courseId=${input.chapter.courseId})`,
    ...(input.chapter.keyPoints && input.chapter.keyPoints.length > 0
      ? [`Key points:`, ...input.chapter.keyPoints.map((point) => `- ${point}`)]
      : []),
    `Existing candidate nodes (reuse via linkToNodeId when identical; reference only earlier prerequisite chapters as chain premises, never later chapters):`,
    JSON.stringify(existingSummary, null, 2),
    "",
    "Source text:",
    input.sourceText,
    "",
    "Return strict JSON matching:",
    '{"nodes":[{"localId":"p1","linkToNodeId":"optional_existing_n_id","canonicalKey":"snake_case_key","name":"Short English Title","statement":"1–2 crisp self-contained English sentences (≤ 300 chars).","bearer":{"kind":"abstract_formal","entity":"snake_case_entity"},"regime":["applicability_condition"],"corePolarity":"positive","kliType":"principle","repTags":["symbolic","verbal"],"surfaceTerms":[{"term":"中文术语","lang":"zh"}]}],"chains":[{"premises":["p1"],"conclusion":"p2"}]}',
  ].join("\n");
}

function buildStrongModelConsolidationProposer():
  | ConsolidationProposeFn
  | undefined {
  const strongSpec = effectiveSettings().models.strong;
  if (!strongSpec) return undefined;
  const engine = piEngineForSpec(strongSpec, true);

  return async (input) => {
    try {
      const { systemPrompt, prompt } = buildConsolidationPrompt(input);
      const res = await runSubagent([], {
        engine,
        systemPrompt,
        prompt,
        maxTurns: 1,
      });
      return parseConsolidationProposalOutput(res.text);
    } catch (err) {
      console.warn(
        "[maintenance] consolidation strong-model proposer failed; continuing with deterministic rebuild:",
        err,
      );
      return {};
    }
  };
}

function buildStrongModelChapterExtractor(): ChapterExtractFn {
  const strongSpec = effectiveSettings().models.strong;
  if (!strongSpec) {
    throw new MaintenanceError(
      "No strong model slot configured for chapter materialization",
      503,
      "models_not_configured",
    );
  }
  const engine = piEngineForSpec(strongSpec, true);

  return async (
    input: ChapterExtractionPromptInput,
  ): Promise<ChapterExtractionProposal> => {
    const prompt = buildChapterExtractionPrompt(input);

    const res = await runSubagent([], {
      engine,
      systemPrompt: CHAPTER_EXTRACTOR_SYSTEM_PROMPT,
      prompt,
      maxTurns: 1,
    });

    const parsed: unknown = JSON.parse(stripJsonCodeFences(res.text));
    if (!isRecord(parsed) || !Array.isArray(parsed.nodes)) {
      throw new MaintenanceError(
        "Chapter extractor returned invalid proposal JSON",
        502,
        "invalid_extractor_output",
      );
    }
    return parsed as unknown as ChapterExtractionProposal;
  };
}

function buildDeterministicDrillGenerator(): DrillGenerateFn {
  return ({ target }): DrillCandidate[] =>
    buildDeterministicDrillCandidates(target);
}

function buildStrongModelDrillGenerator(): DrillGenerateFn {
  const strongSpec = effectiveSettings().models.strong;
  if (!strongSpec) {
    throw new MaintenanceError(
      "No strong model slot configured for drill precompilation",
      503,
      "models_not_configured",
    );
  }
  const engine = piEngineForSpec(strongSpec, true);

  return async ({ target, signal }): Promise<DrillCandidate[]> => {
    const { systemPrompt, prompt } = buildStrongDrillGenerationPrompt(target);
    const res = await runSubagent([], {
      engine,
      systemPrompt,
      prompt,
      maxTurns: 1,
      abortSignal: signal,
    });
    const parsed: unknown = JSON.parse(stripJsonCodeFences(res.text));
    if (!Array.isArray(parsed)) {
      throw new MaintenanceError(
        "Drill compiler returned invalid JSON array",
        502,
        "invalid_drill_output",
      );
    }
    return normalizeGeneratedDrillCandidates(parsed, target);
  };
}

export function resolveDrillTargets(input: {
  targets?: DrillCompilationTarget[];
  courseId?: string;
  nodeIds?: string[];
  limit?: number;
}): DrillCompilationTarget[] {
  if (Array.isArray(input.targets) && input.targets.length > 0) {
    return input.targets;
  }
  const limit = Math.max(1, Math.min(30, input.limit ?? 10));
  const nodeFilter = input.nodeIds ? new Set(input.nodeIds) : null;
  const retired = new Set<string>();
  for (const tb of stores.graphStore.readTombstones()) {
    if (tb.kind === "merge_into") {
      for (const id of tb.fromIds) retired.add(id);
    } else if (tb.kind === "split_into") {
      retired.add(tb.fromId);
    }
  }

  // Skip nodes that already have full compiled drill coverage (>= 4 drills).
  const existingDrillCounts = new Map<string, number>();
  try {
    for (const drill of stores.drillBankStore.readDrills()) {
      existingDrillCounts.set(drill.nodeId, (existingDrillCounts.get(drill.nodeId) ?? 0) + 1);
    }
  } catch {
    // Missing drill bank simply means no existing coverage.
  }

  const studiedNodeIds = new Set<string>();
  try {
    for (const ev of stores.epistemicStore.readEvents()) {
      if (ev.sourceKind !== "section_summary") studiedNodeIds.add(ev.nodeId);
    }
  } catch {
    // Optional prioritization signal.
  }

  const pool = stores.graphStore.readScopedNodes().filter((node) => {
    if (retired.has(node.id)) return false;
    if (nodeFilter && !nodeFilter.has(node.id)) return false;
    if (input.courseId && !node.courseIds.includes(input.courseId)) return false;
    if (!nodeFilter && (existingDrillCounts.get(node.id) ?? 0) >= 4) return false;
    return true;
  });

  // Prioritize concept nodes, studied/weak nodes first, and round-robin across courses.
  const rank = (node: (typeof pool)[number]): number => {
    const studied = studiedNodeIds.has(node.id) ? 0 : 1;
    const role = node.nodeRole === "supporting" ? 1 : 0;
    const existing = existingDrillCounts.get(node.id) ?? 0;
    return studied * 10 + role * 5 + Math.min(existing, 4);
  };

  let candidates: typeof pool;
  if (input.courseId || nodeFilter) {
    candidates = [...pool].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id)).slice(0, limit);
  } else {
    const byCourse = new Map<string, typeof pool>();
    for (const node of pool) {
      const cid = node.courseIds[0] ?? "default";
      const bucket = byCourse.get(cid);
      if (bucket) bucket.push(node);
      else byCourse.set(cid, [node]);
    }
    const courseQueues = [...byCourse.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, list]) => list.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id)));

    candidates = [];
    let idx = 0;
    while (candidates.length < limit) {
      let added = false;
      for (const q of courseQueues) {
        const item = q[idx];
        if (item) {
          candidates.push(item);
          added = true;
          if (candidates.length >= limit) break;
        }
      }
      if (!added) break;
      idx++;
    }
  }

  return candidates.map((node) => ({
    nodeId: node.id,
    courseId: input.courseId ?? node.courseIds[0],
    name: node.name,
    statement: node.statement,
    regime: node.regime,
    corePolarity: node.corePolarity,
    repTags: node.repTags,
  }));
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(/* turbopackIgnore: true */ filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves effective llama.cpp endpoint or binary+model targets for a given
 * `LlamaEmbedConfig` and optional environment detection snapshot.
 */
export function resolveLlamaTargets(
  llamaConfig: LlamaEmbedConfig,
  detected?: LlamaDetectedEnvironment,
): LlamaResolvedTargets {
  const cfg = resolveEffectiveLlamaConfig(llamaConfig);
  const mode = cfg.mode;
  const optEndpoint = cfg.endpointUrl?.trim() || undefined;
  const envEndpoint = process.env.LH_LLAMA_EMBED_URL?.trim() || undefined;
  const optBinary = cfg.serverBinaryPath?.trim() || undefined;
  const optModel = cfg.modelPath?.trim() || undefined;
  const envModel = process.env.LH_LLAMA_EMBED_MODEL?.trim() || undefined;

  if (mode === "endpoint") {
    return {
      mode,
      endpointUrl: optEndpoint ?? envEndpoint ?? null,
      binaryPath: null,
      modelPath: null,
    };
  }

  if (mode === "auto") {
    const endpointUrl = optEndpoint ?? envEndpoint ?? null;
    if (endpointUrl) {
      return {
        mode,
        endpointUrl,
        binaryPath: null,
        modelPath: null,
      };
    }
  }

  const envDetected = detected ?? detectLocalLlamaEnvironment();
  const binaryPath = optBinary
    ? isExistingFile(optBinary)
      ? optBinary
      : null
    : envDetected.binaryPath;
  const candidateModel = optModel ?? envModel ?? envDetected.modelPath;
  const modelPath =
    candidateModel && isExistingFile(candidateModel) ? candidateModel : null;

  return {
    mode,
    endpointUrl: null,
    binaryPath,
    modelPath,
  };
}

/**
 * Builds an `EmbeddingClientPort` configured according to the persisted
 * `LlamaEmbedConfig`.
 */
export function buildConfiguredLlamaClient(
  llamaConfig: LlamaEmbedConfig,
): EmbeddingClientPort {
  const cfg = resolveEffectiveLlamaConfig(llamaConfig);
  return createLlamaEmbedClient({
    mode: cfg.mode,
    ...(cfg.endpointUrl ? { endpointUrl: cfg.endpointUrl } : {}),
    ...(cfg.serverBinaryPath ? { serverBinaryPath: cfg.serverBinaryPath } : {}),
    ...(cfg.modelPath ? { modelPath: cfg.modelPath } : {}),
    ...(cfg.extraArgs ? { extraArgs: cfg.extraArgs } : {}),
    ...(cfg.batchSize !== undefined ? { defaultBatchSize: cfg.batchSize } : {}),
  });
}

function describeUnavailableLlama(resolved: LlamaResolvedTargets): string {
  if (resolved.mode === "endpoint") {
    return "llama.cpp embedding endpoint is not configured (set endpointUrl or LH_LLAMA_EMBED_URL).";
  }
  if (resolved.mode === "managed") {
    if (!resolved.binaryPath && !resolved.modelPath) {
      return "No llama-server binary or .gguf model found on disk (set serverBinaryPath and modelPath).";
    }
    if (!resolved.binaryPath) {
      return "No llama-server binary found on disk (set serverBinaryPath or LH_LLAMA_SERVER_BIN).";
    }
    return "No .gguf embedding model found on disk (set modelPath or LH_LLAMA_EMBED_MODEL).";
  }
  if (resolved.binaryPath && !resolved.modelPath) {
    return `Found llama-server at ${resolved.binaryPath}, but no .gguf model was found (set modelPath or LH_LLAMA_EMBED_MODEL).`;
  }
  if (!resolved.binaryPath && resolved.modelPath) {
    return `Found .gguf model at ${resolved.modelPath}, but no llama-server binary was found (set serverBinaryPath or endpointUrl).`;
  }
  return "llama.cpp embedding endpoint/binary is not available (configure endpointUrl or local llama-server + .gguf model).";
}

/**
 * Returns current maintenance scheduler configuration, running task state,
 * last-run records, drill bank count, unmaterialized chapter count, and
 * llama.cpp embedding availability & environment detection.
 */
export async function getMaintenanceStatus(): Promise<MaintenanceStatus> {
  startMaintenanceScheduler();
  const s = getScheduler();
  const drillCount = stores.drillBankStore.readDrills().length;
  const unmaterializedChapters = stores.curriculumStore
    .readCourses()
    .chapters.filter(
      (ch) =>
        ch.materializationStatus === "skeleton" ||
        ch.materializationStatus === "queued",
    ).length;

  const effectiveLlama = resolveEffectiveLlamaConfig(s.config.llamaEmbed);
  const llamaDetected = detectLocalLlamaEnvironment();
  const llamaResolved = resolveLlamaTargets(effectiveLlama, llamaDetected);
  const llamaClient = buildConfiguredLlamaClient(effectiveLlama);

  let llamaConfigured = false;
  try {
    llamaConfigured = await llamaClient.isAvailable();
  } catch {
    llamaConfigured = false;
  } finally {
    await llamaClient.dispose?.();
  }

  return {
    config: sanitizeConfig(s.config, s.config),
    runningKind: s.runningKind,
    lastRuns: sanitizeLastRuns(s.lastRuns),
    drillCount,
    unmaterializedChapters,
    llamaConfigured,
    llamaDetected,
    llamaResolved,
  };
}

/**
 * Validates and persists updates to the night maintenance window and local
 * llama.cpp embedding configuration.
 */
export function updateMaintenanceConfig(
  patch: MaintenanceConfigPatch,
): MaintenanceConfig {
  const s = getScheduler();
  if (
    patch.nightWindowEnabled !== undefined &&
    typeof patch.nightWindowEnabled !== "boolean"
  ) {
    throw new MaintenanceError(
      "nightWindowEnabled must be a boolean",
      400,
      "invalid_config",
    );
  }
  if (
    patch.startHour !== undefined &&
    (typeof patch.startHour !== "number" ||
      !Number.isInteger(patch.startHour) ||
      patch.startHour < 0 ||
      patch.startHour > 23)
  ) {
    throw new MaintenanceError(
      "startHour must be an integer between 0 and 23",
      400,
      "invalid_config",
    );
  }
  if (
    patch.endHour !== undefined &&
    (typeof patch.endHour !== "number" ||
      !Number.isInteger(patch.endHour) ||
      patch.endHour < 0 ||
      patch.endHour > 24)
  ) {
    throw new MaintenanceError(
      "endHour must be an integer between 0 and 24",
      400,
      "invalid_config",
    );
  }
  if (patch.llamaEmbed !== undefined) {
    validateLlamaConfigPatch(patch.llamaEmbed);
  }

  const previous = s.config;
  const next = sanitizeConfig(patch, s.config);
  s.config = next;
  try {
    persistState(s);
  } catch (err) {
    s.config = previous;
    throw err;
  }
  return sanitizeConfig(s.config, s.config);
}

/**
 * Probes the configured (or overridden) llama.cpp embedding target by running a
 * single live probe string and returning vector dimensionality and latency.
 */
export async function testLlamaEmbeddingConnection(
  overrideConfig?: Partial<LlamaEmbedConfig>,
): Promise<TestLlamaConnectionResult> {
  if (overrideConfig !== undefined) {
    validateLlamaConfigPatch(overrideConfig);
  }
  const s = getScheduler();
  const base = resolveEffectiveLlamaConfig(s.config.llamaEmbed);
  const effectiveConfig = overrideConfig
    ? sanitizeLlamaConfig({ ...base, ...overrideConfig }, base)
    : base;
  const resolved = resolveLlamaTargets(effectiveConfig);
  const client = buildConfiguredLlamaClient(effectiveConfig);

  try {
    const available = await client.isAvailable();
    if (!available) {
      throw new MaintenanceError(
        describeUnavailableLlama(resolved),
        400,
        "llama_not_configured",
      );
    }
    const startedAt = Date.now();
    const vectors = await client.embedTexts([
      "Cognitive Harness local embedding probe",
    ]);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const first = vectors[0];
    if (!first || first.length === 0) {
      throw new MaintenanceError(
        "llama.cpp probe returned an empty embedding vector",
        502,
        "llama_probe_failed",
      );
    }
    return {
      ok: true,
      dimensions: first.length,
      latencyMs,
      resolved,
    };
  } catch (err) {
    if (err instanceof MaintenanceError) throw err;
    throw new MaintenanceError(
      err instanceof Error ? err.message : String(err),
      502,
      "llama_probe_failed",
    );
  } finally {
    await client.dispose?.();
  }
}

/**
 * Executes one maintenance task under single-flight `runningKind` protection,
 * recording the outcome in `maintenance-state.json`.
 */
export async function runMaintenanceTask(
  input: RunMaintenanceTaskInput,
): Promise<unknown> {
  const s = getScheduler();
  if (s.runningKind !== null) {
    throw new MaintenanceError(
      `Maintenance task "${s.runningKind}" is already running`,
      409,
      "maintenance_already_running",
    );
  }

  s.runningKind = input.kind;
  const at = new Date().toISOString();

  try {
    let result: unknown;
    try {
      switch (input.kind) {
      case "llama_embed_batch": {
        const llamaConfig = resolveEffectiveLlamaConfig(s.config.llamaEmbed);
        const client = buildConfiguredLlamaClient(llamaConfig);
        try {
          result = await dispatchMaintenanceJob(
            "llama_embed_batch",
            {
              model: input.model,
              targetKind: input.targetKind,
              limit: input.limit,
              batchSize: input.batchSize ?? llamaConfig.batchSize,
            },
            { embeddingClient: client },
          );
        } finally {
          await client.dispose?.();
        }
        break;
      }
      case "consolidation_batch": {
        const proposeFn =
          input.proposeFn ??
          (input.deterministic
            ? undefined
            : buildStrongModelConsolidationProposer());
        result = await dispatchMaintenanceJob("consolidation_batch", {
          nowIso: input.nowIso ? () => input.nowIso! : undefined,
          nowMs: input.nowMs,
          ...(proposeFn ? { proposeFn } : {}),
          ...(input.summary ? { skipCandidateDiscovery: true } : {}),
        });
        emit("sources-changed", {});
        emit("queue-changed", {});
        break;
      }
      case "chapter_materialize": {
        const chapterId = input.chapterId?.trim();
        let sourceText = input.sourceText;
        if (!chapterId) {
          throw new MaintenanceError(
            "chapterId is required",
            400,
            "invalid_chapter_id",
          );
        }
        const chapter = stores.curriculumStore
          .readCourses()
          .chapters.find((ch) => ch.chapterId === chapterId);
        if (!chapter) {
          throw new MaintenanceError(
            `Chapter not found: ${chapterId}`,
            404,
            "chapter_not_found",
          );
        }
        let provenanceChatId: string | undefined;
        let provenanceMessageId: string | undefined;
        let materialSource = input.materialSource;
        let revalidateMaterial = input.revalidateMaterial;
        if (input.material && typeof sourceText === "string" && sourceText.trim().length > 0) {
          throw new MaintenanceError(
            "Manual sourceText cannot be combined with a material selection",
            400,
            "material_with_source_text",
          );
        }
        if (input.material) {
          if (input.material.courseId !== chapter.courseId) {
            throw new MaintenanceError(
              "Selected material belongs to another course",
              400,
              "material_course_mismatch",
            );
          }
          let snapshot;
          try {
            snapshot = await resolveMaterialSelection(
              input.material.courseId,
              input.material,
            );
          } catch (err) {
            if (err instanceof MaterialError) {
              throw new MaintenanceError(err.message, err.status, err.code);
            }
            throw err;
          }
          sourceText = snapshot.text;
          materialSource = buildMaterialExtractionSource(
            input.material.courseId,
            chapter.chapterId,
            snapshot,
          );
          revalidateMaterial ??= revalidateMaterialExtractionSource;
          provenanceChatId = `material:${snapshot.kind}`;
          provenanceMessageId = `${snapshot.sourceId}@${snapshot.revision}#${snapshot.start}-${snapshot.end}`;
        }
        if (typeof sourceText !== "string" || sourceText.trim().length === 0) {
          throw new MaintenanceError(
            "sourceText is required",
            400,
            "invalid_source_text",
          );
        }

        const extractFn =
          input.extractFn ??
          (input.deterministic
            ? buildDeterministicChapterExtractor(chapter)
            : buildStrongModelChapterExtractor());

        const matResult = await dispatchMaintenanceJob("chapter_materialize", {
          chapter,
          sourceText,
          extractFn,
          candidateLimit: input.candidateLimit,
          ...(provenanceChatId ? { provenanceChatId } : {}),
          ...(provenanceMessageId ? { provenanceMessageId } : {}),
          ...(materialSource ? { materialSource } : {}),
          ...(revalidateMaterial ? { revalidateMaterial } : {}),
        });

        if (matResult.materialized) {
          emit("curriculum-changed", { courseId: chapter.courseId });
          emit("sources-changed", {});
          emit("queue-changed", { courseId: chapter.courseId });
        }
        result = matResult;
        break;
      }
      case "drill_precompile": {
        const targets = resolveDrillTargets({
          targets: input.targets,
          courseId: input.courseId,
          nodeIds: input.nodeIds,
        });
        const generateFn = input.deterministic
          ? buildDeterministicDrillGenerator()
          : buildStrongModelDrillGenerator();
        result = await dispatchMaintenanceJob("drill_precompile", {
          targets,
          generateFn,
        });
        break;
      }
      case "reconcile_epistemic": {
        result = await reconcilePendingEpistemicSync(
          {
            chatStore: stores.chatStore,
            graphStore: stores.graphStore,
            epistemicStore: stores.epistemicStore,
            derivedIndex: stores.derivedIndex,
          },
          {
            sinceIso: input.sinceIso,
            chatIds: input.chatIds,
          },
        );
        break;
      }
      case "migrate_v1": {
        result = await migrateLegacyGraphAndFlashcards({
          hypergraphStore: stores.graphStore,
          epistemicStore: stores.epistemicStore,
          derivedIndex: stores.derivedIndex,
        });
        emit("sources-changed", {});
        emit("epistemic-changed", {});
        break;
      }
      default: {
        throw new MaintenanceError(
          `Unsupported maintenance kind: ${String((input as { kind?: unknown }).kind)}`,
          400,
          "invalid_kind",
        );
      }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      s.lastRuns[input.kind] = {
        at,
        ok: false,
        error: truncateUtf8Bytes(message, MAINTENANCE_ERROR_MAX_BYTES),
      };
      try {
        persistState(s);
      } catch (persistErr) {
        console.error(
          "[maintenance-scheduler] failed to persist maintenance outcome:",
          persistErr,
        );
      }
      throw err;
    }

    const summary = summarizeMaintenanceResult(input.kind, result);
    const previous = s.lastRuns[input.kind];
    s.lastRuns[input.kind] = { at, ok: true, summary };
    try {
      persistState(s);
    } catch (err) {
      if (previous === undefined) delete s.lastRuns[input.kind];
      else s.lastRuns[input.kind] = previous;
      throw err;
    }
    return input.summary ? summary : result;
  } finally {
    s.runningKind = null;
  }
}

function isHourInWindow(
  hour: number,
  startHour: number,
  endHour: number,
): boolean {
  if (startHour === endHour) return false;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Deterministic night maintenance tick: checks enabled flag, `[startHour, endHour)`
 * window, once-per-day guard, and `activeLockRegistry` before dispatching
 * `llama_embed_batch` and `consolidation_batch`.
 */
export async function tickNightMaintenance(
  now: Date = new Date(),
): Promise<NightTickResult> {
  const s = getScheduler();
  if (!s.config.nightWindowEnabled) {
    return { ran: false, reason: "disabled" };
  }
  if (s.runningKind !== null) {
    return { ran: false, reason: "already_running" };
  }
  const hour = now.getHours();
  if (!isHourInWindow(hour, s.config.startHour, s.config.endHour)) {
    return { ran: false, reason: "outside_window" };
  }
  const today = formatLocalDate(now);
  if (s.lastNightRunDate === today) {
    return { ran: false, reason: "already_ran_today" };
  }
  const locks = activeLockRegistry.snapshot();
  if (locks.activeChatIds.length > 0 || locks.activeProblemNodeIds.length > 0) {
    return { ran: false, reason: "active_locks_present" };
  }

  const embedResult = await runMaintenanceTask({
    kind: "llama_embed_batch",
    summary: true,
  });
  const consolidationResult = await runMaintenanceTask({
    kind: "consolidation_batch",
    nowIso: now.toISOString(),
    nowMs: now.getTime(),
    summary: true,
  });

  s.lastNightRunDate = today;
  persistState(s);

  return {
    ran: true,
    embedResult,
    consolidationResult,
  };
}

// ─── Q6 Drills Bank & Semantic Grading Helpers ───────────────────────────────

export interface ListDrillsInput {
  courseId?: string;
  nodeId?: string;
  limit?: number;
}

export function listCompiledDrills(input: ListDrillsInput = {}): {
  drills: CompiledDrillItem[];
  total: number;
} {
  const all = stores.drillBankStore.readDrills({
    ...(input.courseId ? { courseId: input.courseId } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
  });
  const limit =
    typeof input.limit === "number" &&
    Number.isFinite(input.limit) &&
    input.limit > 0
      ? Math.min(200, Math.round(input.limit))
      : 20;
  return {
    drills: all.slice(0, limit),
    total: all.length,
  };
}

export interface GradeDrillAttemptInput {
  drillId: string;
  answer: string;
  latencyMs: number;
  confidence?: number;
  nowIso?: string;
  /** Optional semantic grader override (tests / composition seam). */
  gradeFn?: SemanticDrillGradeFn;
}

export interface GradeDrillAttemptResult {
  ok: true;
  drillId: string;
  graded: boolean;
  ungraded: boolean;
  correct: boolean | null;
  expectedAnswer: string;
  rationale?: string;
  matchedConcepts?: string[];
  missedConcepts?: string[];
  conditionsSatisfied?: string[];
  conditionsMissed?: string[];
  latencyMs: number;
  retry?: boolean;
  reason?: string;
}

function defaultSemanticDrillGradeFn(
  request: SemanticDrillGradeRequest,
): Promise<unknown> {
  const strongSpec = effectiveSettings().models.strong;
  if (!strongSpec) {
    throw new Error("No strong model slot configured for semantic drill grading");
  }
  const engine = piEngineForSpec(strongSpec, true);
  const { systemPrompt, prompt } = buildSemanticDrillGradingPrompt(request);
  return runSubagent([], {
    engine,
    systemPrompt,
    prompt,
    maxTurns: 1,
  }).then((res) => res.text);
}

function uniqueGradingStrings(values: ReadonlyArray<unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = trimmed.normalize("NFKC").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function ungradedDrillResult(input: {
  drillId: string;
  latencyMs: number;
  reason: string;
  rationale: string;
  grade?: {
    matchedConcepts: string[];
    missedConcepts: string[];
    conditionsSatisfied: string[];
    conditionsMissed: string[];
  };
}): GradeDrillAttemptResult {
  return {
    ok: true,
    drillId: input.drillId,
    graded: false,
    ungraded: true,
    correct: null,
    expectedAnswer: "",
    rationale: input.rationale,
    ...(input.grade
      ? {
          matchedConcepts: input.grade.matchedConcepts,
          missedConcepts: input.grade.missedConcepts,
          conditionsSatisfied: input.grade.conditionsSatisfied,
          conditionsMissed: input.grade.conditionsMissed,
        }
      : {}),
    latencyMs: input.latencyMs,
    retry: true,
    reason: input.reason,
  };
}

/**
 * Grades a Q6 drill attempt. Fixed-option drills accept only the exact option
 * id; free-text drills are graded semantically by the configured strong model
 * using concepts, conditions, and multilingual reasoning. Uncertain or
 * unavailable grading returns an ungraded/retry result and records no evidence.
 */
export async function gradeAndRecordDrillAttempt(
  input: GradeDrillAttemptInput,
): Promise<GradeDrillAttemptResult> {
  const drillId = input.drillId.trim();
  if (!drillId) {
    throw new MaintenanceError("drillId is required", 400, "invalid_drill_id");
  }
  if (typeof input.answer !== "string") {
    throw new MaintenanceError(
      "answer must be a string",
      400,
      "invalid_answer",
    );
  }
  if (
    typeof input.latencyMs !== "number" ||
    !Number.isFinite(input.latencyMs) ||
    input.latencyMs < 0
  ) {
    throw new MaintenanceError(
      "latencyMs must be a non-negative number",
      400,
      "invalid_latency",
    );
  }

  const drill = stores.drillBankStore
    .readDrills({ includeRetired: true })
    .find((item) => item.drillId === drillId);
  if (!drill) {
    throw new MaintenanceError(
      `Drill not found: ${drillId}`,
      404,
      "drill_not_found",
    );
  }

  const expectedAnswer = drill.correctAnswer ?? "";
  const latencyMs = Math.round(input.latencyMs);
  const nowIso = input.nowIso ?? new Date().toISOString();
  const confidence =
    typeof input.confidence === "number" && Number.isFinite(input.confidence)
      ? Math.min(1, Math.max(0, input.confidence))
      : undefined;

  const tombstones = stores.graphStore.readTombstones();
  const crossEdges = stores.graphStore.readCrossEdges();
  const resolvedNodeId = resolveTombstoneChain(drill.nodeId, tombstones);

  const hasFixedOptions = Array.isArray(drill.options) && drill.options.length > 0;
  let result: GradeDrillAttemptResult;

  if (hasFixedOptions) {
    // Older banks may have stored a label as the answer key. Resolve only
    // unique keys and always compare the submitted option by ID.
    const options = drill.options!;
    const key = expectedAnswer.trim();
    const ids = options.filter(opt => opt.id === key);
    const matches = ids.length ? ids : options.filter(opt => opt.label.trim() === key);
    if (!key || matches.length !== 1 || !matches[0]?.id ||
        new Set(options.map(opt => opt.id)).size !== options.length) {
      return ungradedDrillResult({
        drillId, latencyMs, reason: "uncertain",
        rationale: "The saved answer key is ambiguous. Skip this drill or regenerate it.",
      });
    }
    const expectedId = matches[0].id;
    const correct = input.answer.trim() === expectedId;
    result = {
      ok: true,
      drillId: drill.drillId,
      graded: true,
      ungraded: false,
      correct,
      expectedAnswer: expectedId,
      latencyMs,
    };
  } else {
    const targetNode =
      stores.graphStore.readScopedNodes().find((node) => node.id === resolvedNodeId) ??
      null;
    const drillConcepts = Array.isArray(drill.concepts)
      ? uniqueGradingStrings(drill.concepts)
      : [];
    const concepts =
      drillConcepts.length > 0
        ? drillConcepts
        : targetNode
          ? uniqueGradingStrings([targetNode.name, targetNode.statement])
          : uniqueGradingStrings([drill.prompt]);
    const conditions = Array.isArray(drill.conditions)
      ? uniqueGradingStrings(drill.conditions)
      : uniqueGradingStrings(targetNode?.regime ?? []);
    const request: SemanticDrillGradeRequest = {
      drill: {
        drillId: drill.drillId,
        nodeId: drill.nodeId,
        prompt: drill.prompt,
        correctAnswer: drill.correctAnswer,
        rubric: drill.rubric,
        concepts,
        conditions,
        drillKind: drill.drillKind ?? "recall",
      },
      concepts,
      conditions,
      learnerAnswer: input.answer,
      targetNode: targetNode
        ? {
            name: targetNode.name,
            statement: targetNode.statement,
            regime: targetNode.regime,
            corePolarity: targetNode.corePolarity,
            aliases: targetNode.aliases,
          }
        : null,
    };

    let rawGrade: unknown;
    try {
      rawGrade = await (input.gradeFn ?? defaultSemanticDrillGradeFn)(request);
    } catch {
      return ungradedDrillResult({
        drillId: drill.drillId,
        latencyMs,
        reason: "unavailable",
        rationale:
          "Semantic grader is unavailable; no evidence was recorded. Retry this drill.",
      });
    }

    const parsed = parseSemanticDrillGrade(rawGrade);
    if (!parsed) {
      return ungradedDrillResult({
        drillId: drill.drillId,
        latencyMs,
        reason: "unavailable",
        rationale:
          "Semantic grading was inconclusive; no evidence was recorded. Retry this drill.",
      });
    }
    if (parsed.verdict === "uncertain") {
      return ungradedDrillResult({
        drillId: drill.drillId,
        latencyMs,
        reason: "uncertain",
        rationale: parsed.rationale,
        grade: parsed,
      });
    }

    const correct = parsed.verdict === "correct";
    result = {
      ok: true,
      drillId: drill.drillId,
      graded: true,
      ungraded: false,
      correct,
      expectedAnswer,
      rationale: parsed.rationale,
      matchedConcepts: parsed.matchedConcepts,
      missedConcepts: parsed.missedConcepts,
      conditionsSatisfied: parsed.conditionsSatisfied,
      conditionsMissed: parsed.conditionsMissed,
      latencyMs,
    };
  }

  const correct = result.correct === true;
  const event: EpistemicEvent = {
    eventId: `${VERIFIED_DRILL_EVENT_ID_PREFIX}${drill.drillId}:${nowIso}:${randomBytes(4).toString("hex")}`,
    timestamp: nowIso,
    ...(drill.courseId ? { courseId: drill.courseId } : {}),
    sourceKind: "practice",
    nodeId: resolvedNodeId,
    status: correct ? "demonstrated" : "failed",
    ...(!correct ? { errorKind: "cue_miss" } : {}),
    tierEvaluated: drill.tier ?? 1,
    directAttempt: true,
    hintRung: 0,
    latencyMs,
    ...(confidence !== undefined ? { confidence } : {}),
  };

  await withLedgerWriteLock(() => {
    stores.epistemicStore.appendEvents([event]);
  });

  if (stores.derivedIndex) {
    try {
      const cached = await stores.derivedIndex.getCachedNodeStates([
        resolvedNodeId,
      ]);
      const workingStates = new Map<string, DerivedNodeState>();
      if (cached[resolvedNodeId]) {
        workingStates.set(resolvedNodeId, cached[resolvedNodeId]);
        applyIncrementalEvent(workingStates, event, { tombstones, crossEdges });
        const updated = workingStates.get(resolvedNodeId);
        if (updated) {
          await stores.derivedIndex.upsertNodeStateDelta([updated]);
        }
      } else {
        // Cache was invalidated/unbuilt: rebuild this node from authoritative
        // raw history (which already contains the appended verified_drill event).
        const replayed = replayEpistemicState(
          stores.epistemicStore.readEvents(),
          tombstones,
          crossEdges,
          Date.parse(nowIso),
        );
        const updated = replayed.get(resolvedNodeId);
        if (updated) {
          await stores.derivedIndex.upsertNodeStateDelta([updated]);
        }
      }
    } catch (err) {
      console.warn("[drills] derivedIndex state update failed:", err);
    }
  }

  emit("epistemic-changed", { nodeIds: [resolvedNodeId] });
  emit("queue-changed", {
    ...(drill.courseId ? { courseId: drill.courseId } : {}),
  });

  return result;
}
