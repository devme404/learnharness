import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ModelCatalogResponse, PluginBackendContext, PluginModelSpec } from "learnharness-plugin-api";
type ModelCatalogEntry = NonNullable<ModelCatalogResponse["models"]>[number];
import { checkSource, texRepairFailure } from "./contract.ts";

type InferenceRequest = Parameters<PluginBackendContext["inference"]["complete"]>[0];
type InferenceContext = InferenceRequest["context"];

export interface RepairTexInput {
  hash?: string;
  source: string;
  stderr?: string;
  previousSource?: string;
  attempt?: number;
}

export interface RepairTexResult {
  hash: string;
  source: string;
  cached: boolean;
}

const RAW_INELIGIBLE_PROVIDERS = new Set(["antigravity"]);

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseRepairsRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof k === "string" && k.length > 0 && typeof v === "string" && v.trim().length > 0) {
      out[k] = v;
    }
  }
  return out;
}

function slotSpec(
  slot: { model?: { provider: string; id: string }; thinkingLevel?: PluginModelSpec["thinkingLevel"] } | null | undefined,
): PluginModelSpec | undefined {
  if (!slot?.model) return undefined;
  return {
    provider: slot.model.provider,
    id: slot.model.id,
    ...(slot.thinkingLevel ? { thinkingLevel: slot.thinkingLevel } : {}),
  };
}

/** Availability, host background policy and raw-inference admission are
 * checked against the host catalog before selecting a model: absent providers,
 * missing keys, disabled background consent, missing models, non-text models
 * and ACP-only providers are not eligible for a background `complete` request. */
function rawRepairEligible(catalog: ModelCatalogResponse, spec: PluginModelSpec): boolean {
  if (RAW_INELIGIBLE_PROVIDERS.has(spec.provider)) return false;
  const provider = (catalog.providers ?? []).find(entry => entry.id === spec.provider);
  if (!provider?.keyPresent || provider.backgroundAllowed === false) return false;
  const model = (catalog.models ?? []).find(entry => entry.provider === spec.provider && entry.id === spec.id);
  return !!model && Array.isArray(model.input) && model.input.includes("text");
}

function fallbackThinkingLevel(model: ModelCatalogEntry): PluginModelSpec["thinkingLevel"] | undefined {
  if (!model.reasoning || !Array.isArray(model.supportedLevels)) return undefined;
  for (const level of ["low", "minimal", "off"] as const) {
    if (model.supportedLevels.includes(level)) return level;
  }
  return undefined;
}

function selectRepairModel(catalog: ModelCatalogResponse): PluginModelSpec {
  const preferred = [
    slotSpec(catalog.slots?.cheap),
    slotSpec(catalog.slots?.strong),
    slotSpec(catalog.defaults),
  ].filter((spec): spec is PluginModelSpec => !!spec);
  for (const spec of preferred) {
    if (rawRepairEligible(catalog, spec)) return spec;
  }
  const candidates = (catalog.models ?? []).filter(model =>
    rawRepairEligible(catalog, { provider: model.provider, id: model.id }));
  candidates.sort((a, b) => {
    const costA = a.cost ? a.cost.input + a.cost.output : Number.POSITIVE_INFINITY;
    const costB = b.cost ? b.cost.input + b.cost.output : Number.POSITIVE_INFINITY;
    return costA - costB || a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
  });
  const chosen = candidates[0];
  if (!chosen) throw texRepairFailure("unavailable", "No eligible raw-inference model is available for TeX repair.");
  const thinkingLevel = fallbackThinkingLevel(chosen);
  return {
    provider: chosen.provider,
    id: chosen.id,
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

function extractRepairedTex(raw: string): string {
  const trimmed = raw.trim();
  const exact = /^```(?:tikz|tex|latex|pgfplots|circuitikz)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (exact) return exact[1]!.trim();
  const embedded = /```(?:tikz|tex|latex|pgfplots|circuitikz)?[ \t]*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  if (embedded) return embedded[1]!.trim();
  return trimmed;
}

function parseRepairInput(value: unknown): {
  source: string;
  stderr: string;
  previousSource?: string;
  attempt: number;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("A source string is required for TeX repair.");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.source !== "string") throw new Error("TeX repair requires a source string.");
  checkSource("tikz", record.source);
  const stderr = typeof record.stderr === "string" ? record.stderr : "";
  const previousSource = typeof record.previousSource === "string" && record.previousSource.trim().length > 0
    ? record.previousSource
    : undefined;
  if (previousSource) checkSource("tikz", previousSource);
  const attempt = typeof record.attempt === "number" && Number.isInteger(record.attempt) && record.attempt > 0
    ? record.attempt
    : 1;
  return { source: record.source, stderr, previousSource, attempt };
}

function parseRepairHash(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A repair hash is required.");
  const hash = (value as Record<string, unknown>).hash;
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("A valid SHA-256 repair hash is required.");
  return hash;
}

export function installTexRepairs(ctx: PluginBackendContext, assertActive: () => void): () => void {
  const repairsFile = path.join(ctx.dataDirectory, "tex-repairs.json");

  let repairs: Record<string, string> = {};
  try {
    repairs = parseRepairsRecord(JSON.parse(fs.readFileSync(repairsFile, "utf8")));
  } catch {
    repairs = {};
  }

  let repairWriteChain: Promise<void> = Promise.resolve();
  const mutateRepairs = <T>(mutate: () => { next?: Record<string, string>; result: T }): Promise<T> => {
    const task = repairWriteChain.catch(() => {}).then(() => {
      assertActive();
      const { next, result } = mutate();
      if (!next) return result;
      fs.mkdirSync(ctx.dataDirectory, { recursive: true });
      const temporary = path.join(ctx.dataDirectory, `.tex-repairs-${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        fs.renameSync(temporary, repairsFile);
      } finally { fs.rmSync(temporary, { force: true }); }
      repairs = next;
      return result;
    });
    repairWriteChain = task.then(() => undefined, () => undefined);
    return task;
  };

  const unregisterGetRepairs = ctx.handle("get-repairs", () => {
    assertActive();
    return { ...repairs };
  });

  const unregisterSaveRepair = ctx.handle("save-repair", async input => {
    assertActive();
    const hash = parseRepairHash(input);
    const record = input as Record<string, unknown>;
    if (typeof record.source !== "string") throw new Error("TeX repair requires a source string.");
    const source = record.source;
    checkSource("tikz", source);
    if (repairs[hash] === source) return { hash, source };
    return mutateRepairs(() => {
      if (repairs[hash] === source) return { result: { hash, source } };
      return { next: { ...repairs, [hash]: source }, result: { hash, source } };
    });
  });

  const unregisterDeleteRepair = ctx.handle("delete-repair", async input => {
    assertActive();
    const hash = parseRepairHash(input);
    if (!(hash in repairs)) return { hash, deleted: false };
    return mutateRepairs(() => {
      if (!(hash in repairs)) return { result: { hash, deleted: false } };
      const next = { ...repairs };
      delete next[hash];
      return { next, result: { hash, deleted: true } };
    });
  });

  const unregisterRepairTex = ctx.handle("repair-tex", async (input): Promise<RepairTexResult> => {
    assertActive();
    const { source, stderr, previousSource } = parseRepairInput(input);
    const key = sha256Hex(source);

    let catalog: ModelCatalogResponse;
    try { catalog = await ctx.inference.catalog(); }
    catch {
      assertActive();
      throw texRepairFailure("unavailable", "the host model catalog is unavailable.");
    }
    assertActive();
    const model = selectRepairModel(catalog);
    const brokenCode = previousSource ?? source;
    const context: InferenceContext = {
      systemPrompt: [
        "You repair broken LaTeX/TikZ/PGFPlots/CircuiTikZ/tikz-cd code blocks for standalone TikZJax compilation.",
        "Rules:",
        "1. Do NOT include \\documentclass or \\documentstyle.",
        "2. Load required packages before \\begin{document} (e.g. tikz, circuitikz, tikz-cd, pgfplots, amsmath, amssymb).",
        "3. Use \\pgfplotsset{compat=1.16} for pgfplots.",
        "4. Place tikzpicture/circuitikz/tikzcd directly inside \\begin{document}...\\end{document}, never wrapped in \\[...\\] or $$.",
        "5. Keep all non-math node/label text strictly ASCII (English or math; no CJK/Chinese characters).",
        "6. Load \\usepackage{amssymb} when using \\mathbb, \\mathfrak, \\leqslant, \\geqslant, or similar AMS symbols.",
        "7. Inside PGFPlots axis environments (compat=1.16), never use legacy `circle (2pt)` or `ellipse (a and b)` syntax (which triggers `! Argument of \\pgfmathfloatparse@@ has an extra }` at `\\end{axis}`); use `circle [radius=2pt]` / `ellipse [x radius=..., y radius=...]` or `\\addplot[only marks, mark=*, ...] coordinates {...}`.",
        "8. If a missing font error occurs (e.g. `cmmib5` or `cmbsy5`), avoid `\\boldsymbol`/`\\bm` and use `\\mathbf` or standard math symbols instead.",
        "9. Output ONLY the repaired TeX document text, with no commentary.",
      ].join("\n"),
      messages: [
        {
          role: "user",
          content: [
            "Fix this broken TikZ/TeX block so it compiles cleanly.",
            stderr ? `\nCompiler error:\n${stderr.slice(0, 1500)}` : "",
            `\nTeX source:\n\`\`\`tikz\n${brokenCode}\n\`\`\``,
          ].join("\n"),
          timestamp: Date.now(),
        },
      ],
    };

    let reply;
    try {
      reply = await ctx.inference.complete({
        model,
        context,
        purpose: "background",
        signal: ctx.signal,
      });
    } catch {
      assertActive();
      throw texRepairFailure("inference", "the TeX repair model request failed.");
    }
    assertActive();

    if (reply.stopReason === "aborted") throw texRepairFailure("cancelled", "the TeX repair model request was cancelled.");
    if (reply.stopReason === "error") throw texRepairFailure("inference", "the TeX repair model request failed.");
    if (reply.stopReason !== "stop") throw texRepairFailure("invalid-output", "the TeX repair model did not return a complete document.");
    const rawText = (reply.content ?? [])
      .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
      .map(part => part.text)
      .join("\n");
    const repaired = extractRepairedTex(rawText);
    if (!repaired.trim()) throw texRepairFailure("invalid-output", "the TeX repair model returned an empty document.");
    try { checkSource("tikz", repaired); }
    catch (error) {
      const message = error instanceof Error ? error.message : "";
      throw texRepairFailure(/exceeds/i.test(message) ? "too-large" : "invalid-output", message);
    }
    // Persistence is a separate explicit commit after the renderer verifies
    // compilation and SVG admission, never on an unverified model reply.
    return { hash: key, source: repaired, cached: false };
  });

  return () => {
    unregisterGetRepairs(); unregisterSaveRepair(); unregisterDeleteRepair(); unregisterRepairTex();
  };
}
