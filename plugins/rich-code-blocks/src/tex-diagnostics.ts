export const TEX_ERROR_BYTES = 2048;
const MISSING_FONT_RE = /\bCould not find font\s+([^\s.,;:'"]+)/i;

/** Diagnostics cross the worker boundary as bounded plain text, never markup or
 * a full TeX transcript. The host already renders errors beside the raw block. */
export function boundTexError(message: string): string {
  const clean = message.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const bytes = new TextEncoder().encode(clean);
  return bytes.length <= TEX_ERROR_BYTES ? clean : new TextDecoder().decode(bytes.subarray(0, TEX_ERROR_BYTES - 3), { stream: true }) + "…";
}

export function texErrorMessage(error: unknown, source: string): string {
  const message = error instanceof Error ? error.message : "TeX rendering failed.";
  const log = error && typeof error === "object" && "texLog" in error && typeof error.texLog === "string" ? error.texLog : "";
  const lines = log.slice(0, 4096).split(/\r\n|[\r\n]/);
  const first = lines.findIndex(line => line.startsWith("! "));
  if (first < 0) {
    const missingFont = MISSING_FONT_RE.exec(message);
    if (missingFont) return boundTexError(`TeX compilation failed: ${missingFont[0]}`);
    return boundTexError(message);
  }
  const details = [lines[first]!.slice(2).trim()];
  let lineNumber: number | undefined;
  let excerpt = "";
  for (const line of lines.slice(first + 1, first + 25)) {
    if (line.startsWith("! ")) break;
    const location = /^l\.(\d+)\s*(.*)/.exec(line);
    if (location) {
      // The pinned engine prepends exactly one newline. prepareTexSource keeps
      // authored line breaks intact, including removed class/style declarations.
      lineNumber = Number(location[1]) - 1;
      excerpt = location[2]!.replace(/^\.\.\./, "").trim();
      break;
    }
    if (details.length < 5 && line.trim() && !/^(See |Type |For |\s*\.\.\.|<)/.test(line)) details.push(line.trim());
  }
  const originalLine = lineNumber !== undefined && lineNumber > 0 ? source.split(/\r\n|[\r\n]/)[lineNumber - 1]?.trim() : undefined;
  // A package's own error can report a line in its .sty file. Only attribute
  // it to saved source when the engine's actual excerpt agrees with that line.
  const agrees = originalLine && excerpt && originalLine.replace(/\s+/g, " ").includes(excerpt.replace(/\s+/g, " "));
  const context = agrees ? ` Line ${lineNumber}: ${originalLine.slice(0, 400)}` : "";
  return boundTexError(`TeX compilation failed: ${details.join(" ")}${context}`);
}

export type TexFailureKind = "compile" | "infrastructure" | "limit";

/** Typed engine failure so repair retries only genuine TeX compilation errors. */
export class TexRenderError extends Error {
  readonly kind: TexFailureKind;
  constructor(message: string, kind: TexFailureKind) {
    super(message);
    this.name = "TexRenderError";
    this.kind = kind;
  }
}

/** The pinned engine attaches the bounded TeX log only when compilation failed.
 * Missing TFM font errors are also TeX-source-triggered compilation failures. */
export function isTexCompilationFailure(error: unknown): boolean {
  if (error instanceof Error && MISSING_FONT_RE.test(error.message)) return true;
  if (!error || typeof error !== "object" || !("texLog" in error)) return false;
  const log = (error as { texLog?: unknown }).texLog;
  if (typeof log !== "string") return false;
  return log.slice(0, 4096).split(/\r\n|[\r\n]/).some(line => line.startsWith("! "));
}

/** Accept explicit worker metadata when present; legacy/test replies infer only
 * the known bounded compiler-diagnostic shape and otherwise fail closed. */
export function texFailureKindForReply(kind: unknown, message: string): TexFailureKind {
  if (kind === "compile" || kind === "infrastructure" || kind === "limit") return kind;
  if (/^TeX compilation failed:/.test(message)) return "compile";
  if (/2 MiB|exceeds the .* limit|queue is full/i.test(message)) return "limit";
  return "infrastructure";
}

/** Classify errors crossing the RenderService boundary. Only explicit compiler
 * failures are retryable; cancellation stays a separate AbortError path. */
export function classifyTexError(error: unknown): TexFailureKind | "cancelled" {
  if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
  if (error instanceof Error && error.name === "AbortError") return "cancelled";
  if (error instanceof TexRenderError) return error.kind;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/^TeX compilation failed/.test(message)) return "compile";
  if (/exceeded .* seconds|worker failed|unreadable result|Could not start TeX|resources must be local/i.test(message)) return "infrastructure";
  if (/2 MiB|exceeds the|exceeds .* limit|queue is full|Empty tikz/i.test(message)) return "limit";
  return "infrastructure";
}
