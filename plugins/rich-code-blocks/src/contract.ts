export const FAMILIES = ["chemicalStructures", "musicalNotation", "technicalDiagrams"] as const;
export type Family = typeof FAMILIES[number];
export type Language = "smiles" | "abc" | "tikz";
export interface Settings {
  version: 1;
  revision: number;
  chemicalStructures: boolean;
  musicalNotation: boolean;
  technicalDiagrams: boolean;
}
export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  version: 1, revision: 0, chemicalStructures: false, musicalNotation: false, technicalDiagrams: false,
});
export const LANGUAGES: Record<Family, Language> = {
  chemicalStructures: "smiles", musicalNotation: "abc", technicalDiagrams: "tikz",
};
export const LABELS: Record<Family, string> = {
  chemicalStructures: "Chemical structures", musicalNotation: "Musical notation", technicalDiagrams: "Technical diagrams",
};
export const INSTRUCTIONS: Record<Family, string> = {
  chemicalStructures: "For chemical structures, use a smiles fenced code block containing one SMILES molecule. Write explanations outside the block; do not author raw SVG.",
  musicalNotation: "For musical notation, use an abc fenced code block containing one complete ABC tune with X:, M:, L: and K: headers. It renders a static score, not audio; do not author raw SVG.",
  technicalDiagrams: [
    "For static technical diagrams, use a tikz fenced code block — the fence language must be exactly `tikz` (not `latex`, `tex`, `circuitikz`, or `pgfplots`) — containing one self-contained TeX document. These blocks support physics/free-body diagrams, geometry, circuit schematics (not simulation), commutative diagrams, and analytic function plots.",
    "Keep non-math TikZ node label text ASCII (English words or math). The bundled engine has no CJK fonts, so Chinese label text fails compilation.",
    "Every block is compiled independently. Put all required package and library declarations before \\begin{document}, then the diagram, then \\end{document}. The engine supplies the standalone document class: never include \\documentclass or \\documentstyle, and never rely on declarations from another block.",
    "Explicitly load the packages required by the diagram: \\usepackage{tikz}, \\usepackage{circuitikz}, \\usepackage{tikz-cd}, or \\usepackage{pgfplots}. For labels using \\text{...} or aligned equations, also load \\usepackage{amsmath}; for \\mathbb or \\mathfrak, load \\usepackage{amssymb}. Declare needed TikZ libraries with \\usetikzlibrary in the preamble.",
    "Place the tikzpicture, circuitikz, or tikzcd environment directly inside document. Do not wrap the diagram in \\[...\\], $$...$$, or an equation environment. Use $...$ for math in TikZ node labels; tikzcd cells already use math mode.",
    "The bundled PGFPlots version is 1.16. For plots, put \\pgfplotsset{compat=1.16} in the preamble; do not request 1.18 or another newer version. Inside axis environments, use circle [radius=2pt] or \\addplot[only marks, ...] instead of legacy circle (2pt) syntax.",
    "Write explanations outside the block. Author notation, not raw SVG, JavaScript, or external resources.",
  ].join("\n\n"),
};
export const SOURCE_LIMITS: Record<Language, number> = { smiles: 2 * 1024, abc: 16 * 1024, tikz: 32 * 1024 };
export const SVG_LIMIT = 2 * 1024 * 1024;
export const TEX_TIMEOUT_MS = 10_000;
export const TEX_QUEUE_LIMIT = 16;
export const CACHE_ENTRIES = 32;
export const CACHE_BYTES = 8 * 1024 * 1024;

export function parseSettings(value: unknown): Settings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Rich code blocks settings.");
  const record = value as Record<string, unknown>;
  if (record.version !== 1) throw new Error("Unsupported Rich code blocks settings version; the saved file has not been changed.");
  if (Object.keys(record).some(key => !["version", "revision", "inkColor", ...FAMILIES].includes(key))) throw new Error("Unknown Rich code blocks settings fields.");
  if (!Number.isSafeInteger(record.revision) || (record.revision as number) < 0 || FAMILIES.some(key => typeof record[key] !== "boolean")) {
    throw new Error("Invalid Rich code blocks settings.");
  }
  // Legacy v1 inkColor is accepted above but deliberately omitted: theme Text
  // now owns neutral ink. Reads never rewrite disk; normal saves drop the key.
  return { version: 1, revision: record.revision as number, chemicalStructures: record.chemicalStructures as boolean,
    musicalNotation: record.musicalNotation as boolean, technicalDiagrams: record.technicalDiagrams as boolean };
}

export function parseChange(value: unknown): { family: Family; enabled: boolean } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A family and boolean enabled value are required.");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || !FAMILIES.includes(record.family as Family) || typeof record.enabled !== "boolean") {
    throw new Error("A known family and boolean enabled value are required.");
  }
  return { family: record.family as Family, enabled: record.enabled };
}

export function checkSource(language: Language, source: string): void {
  if (new TextEncoder().encode(source).byteLength > SOURCE_LIMITS[language]) throw new Error(`${language} source exceeds the ${SOURCE_LIMITS[language] / 1024} KiB limit.`);
  if (!source.trim()) throw new Error(`Empty ${language} source.`);
}

export function checkSvgSize(svg: string): void {
  if (new TextEncoder().encode(svg).byteLength > SVG_LIMIT) throw new Error("Rendered SVG exceeds the 2 MiB limit.");
}

/** Curated, host-safe reasons for automatic TikZ repair failures. The
 * backend encodes only a code in bridge errors; the frontend maps it to these
 * fixed strings so raw provider/model diagnostics never reach the learner. */
export const TEX_REPAIR_FAILURE_PREFIX = "TeX repair failed:";
export type TexRepairFailureCode = "unavailable" | "inference" | "invalid-output" | "too-large" | "cancelled";
export type TexRepairFailureCategory = TexRepairFailureCode | "exhausted" | "limit" | "infrastructure" | "unknown";
export const TEX_REPAIR_FAILURE_REASONS: Record<TexRepairFailureCategory, string> = {
  unavailable: "Automatic TeX repair is unavailable: no eligible raw-inference model is configured.",
  inference: "Automatic TeX repair failed: the repair model request did not complete.",
  "invalid-output": "Automatic TeX repair failed: the repair model returned unusable TeX source.",
  "too-large": "Automatic TeX repair failed: the repair source exceeded the 32 KiB limit.",
  cancelled: "Automatic TeX repair was cancelled.",
  exhausted: "Automatic TeX repair failed after two attempts.",
  limit: "Automatic TeX repair failed: the repaired output was rejected by SVG admission.",
  infrastructure: "Automatic TeX repair failed: the TeX worker failed while verifying the repair.",
  unknown: "Automatic TeX repair failed.",
};
export function texRepairFailure(code: TexRepairFailureCode, detail?: string): Error {
  return new Error(`${TEX_REPAIR_FAILURE_PREFIX} ${code}: ${detail ?? TEX_REPAIR_FAILURE_REASONS[code]}`);
}
export function parseTexRepairFailure(error: unknown): TexRepairFailureCode | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = /^TeX repair failed: ([a-z-]+):/.exec(message);
  const code = match?.[1];
  return code === "unavailable" || code === "inference" || code === "invalid-output" || code === "too-large" || code === "cancelled" ? code : undefined;
}
