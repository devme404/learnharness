import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ModelCatalogResponse, PluginBackendContext, PluginModelSpec } from "learnharness-plugin-api";
import { checkSource, DEFAULT_SETTINGS, FAMILIES, INSTRUCTIONS, parseChange, parseSettings, type Settings } from "./contract.ts";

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

function selectRepairModel(catalog: ModelCatalogResponse): PluginModelSpec {
  if (catalog.slots?.cheap?.model) {
    return {
      provider: catalog.slots.cheap.model.provider,
      id: catalog.slots.cheap.model.id,
      ...(catalog.slots.cheap.thinkingLevel ? { thinkingLevel: catalog.slots.cheap.thinkingLevel } : {}),
    };
  }
  if (catalog.slots?.strong?.model) {
    return {
      provider: catalog.slots.strong.model.provider,
      id: catalog.slots.strong.model.id,
      ...(catalog.slots.strong.thinkingLevel ? { thinkingLevel: catalog.slots.strong.thinkingLevel } : {}),
    };
  }
  if (catalog.defaults?.model) {
    return {
      provider: catalog.defaults.model.provider,
      id: catalog.defaults.model.id,
      ...(catalog.defaults.thinkingLevel ? { thinkingLevel: catalog.defaults.thinkingLevel } : {}),
    };
  }
  const availableProviders = new Set(
    (catalog.providers ?? []).filter(p => p.keyPresent).map(p => p.id),
  );
  const candidates = (catalog.models ?? []).filter(
    m => availableProviders.size === 0 || availableProviders.has(m.provider),
  );
  candidates.sort((a, b) => {
    const costA = a.cost ? a.cost.input + a.cost.output : Number.POSITIVE_INFINITY;
    const costB = b.cost ? b.cost.input + b.cost.output : Number.POSITIVE_INFINITY;
    return costA - costB;
  });
  const chosen = candidates[0] ?? catalog.models?.[0];
  if (!chosen) throw new Error("No available model in catalog for TeX repair.");
  return { provider: chosen.provider, id: chosen.id };
}

function extractRepairedTex(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:tikz|tex|latex)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  const body = fenced ? fenced[1]!.trim() : trimmed;
  return body;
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
  const attempt = typeof record.attempt === "number" && Number.isInteger(record.attempt) && record.attempt > 0
    ? record.attempt
    : 1;
  return { source: record.source, stderr, previousSource, attempt };
}

export function activate(ctx: PluginBackendContext): () => void {
  const file = path.join(ctx.dataDirectory, "settings.json");
  const repairsFile = path.join(ctx.dataDirectory, "tex-repairs.json");

  let settings: Settings;
  try { settings = parseSettings(JSON.parse(fs.readFileSync(file, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    settings = { ...DEFAULT_SETTINGS };
  }

  let repairs: Record<string, string> = {};
  try {
    repairs = parseRepairsRecord(JSON.parse(fs.readFileSync(repairsFile, "utf8")));
  } catch {
    repairs = {};
  }

  const instructionDisposers: (() => void)[] = [];
  const updateInstructions = () => {
    instructionDisposers.splice(0).forEach(dispose => dispose());
    for (const family of FAMILIES) if (settings[family]) {
      instructionDisposers.push(ctx.registerInstructions({ agents: ["prober", "teacher", "practice"], text: INSTRUCTIONS[family] }));
    }
  };
  const assertActive = () => { if (ctx.signal.aborted) throw new Error("Rich code blocks is disabled."); };
  updateInstructions();
  const unregisterGet = ctx.handle("get-settings", () => { assertActive(); return { ...settings }; });
  const nextRevision = () => {
    if (settings.revision === Number.MAX_SAFE_INTEGER) throw new Error("Settings revision limit reached.");
    return settings.revision + 1;
  };
  const commit = (next: Settings, instructionsChanged = false) => {
    fs.mkdirSync(ctx.dataDirectory, { recursive: true });
    const temporary = path.join(ctx.dataDirectory, `.settings-${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(next) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
    settings = next;
    if (instructionsChanged) updateInstructions();
    ctx.events.emit("settings-changed", { ...settings });
    return { ...settings };
  };
  const unregisterSave = ctx.handle("set-family", input => {
    assertActive();
    const { family, enabled } = parseChange(input);
    if (settings[family] === enabled) return { ...settings };
    return commit({ ...settings, revision: nextRevision(), [family]: enabled }, true);
  });

  let repairWriteChain = Promise.resolve();
  const saveRepairAtomic = (key: string, repairedSource: string): Promise<void> => {
    const task = repairWriteChain.catch(() => {}).then(() => {
      assertActive();
      const next = { ...repairs, [key]: repairedSource };
      fs.mkdirSync(ctx.dataDirectory, { recursive: true });
      const temporary = path.join(ctx.dataDirectory, `.tex-repairs-${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        fs.renameSync(temporary, repairsFile);
      } finally { fs.rmSync(temporary, { force: true }); }
      repairs = next;
    });
    repairWriteChain = task;
    return task;
  };

  const unregisterGetRepairs = ctx.handle("get-repairs", () => {
    assertActive();
    return { ...repairs };
  });

  const unregisterRepairTex = ctx.handle("repair-tex", async (input): Promise<RepairTexResult> => {
    assertActive();
    const { source, stderr, previousSource, attempt } = parseRepairInput(input);
    const key = sha256Hex(source);
    if (attempt <= 1 && !previousSource && repairs[key]) {
      return { hash: key, source: repairs[key]!, cached: true };
    }

    const catalog = await ctx.inference.catalog();
    assertActive();
    const model = selectRepairModel(catalog);
    const brokenCode = previousSource ?? source;
    const context: InferenceContext = {
      systemPrompt: [
        "You repair broken LaTeX/TikZ/PGFPlots/CircuiTikZ/tikz-cd code blocks for standalone TikZJax compilation.",
        "Rules:",
        "1. Do NOT include \\documentclass or \\documentstyle.",
        "2. Load required packages before \\begin{document} (e.g. tikz, circuitikz, tikz-cd, pgfplots, amsmath).",
        "3. Use \\pgfplotsset{compat=1.16} for pgfplots.",
        "4. Place tikzpicture/circuitikz/tikzcd directly inside \\begin{document}...\\end{document}, never wrapped in \\[...\\] or $$.",
        "5. Output ONLY the repaired TeX document text, with no commentary.",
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

    const reply = await ctx.inference.complete({
      model,
      context,
      purpose: "background",
      signal: ctx.signal,
    });
    assertActive();

    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      throw new Error(reply.errorMessage || "TeX repair inference failed.");
    }
    const rawText = (reply.content ?? [])
      .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
      .map(part => part.text)
      .join("\n");
    const repaired = extractRepairedTex(rawText);
    checkSource("tikz", repaired);
    await saveRepairAtomic(key, repaired);
    return { hash: key, source: repaired, cached: false };
  });

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    unregisterGet(); unregisterSave();
    unregisterGetRepairs(); unregisterRepairTex();
    instructionDisposers.splice(0).forEach(dispose => dispose());
  };
}
