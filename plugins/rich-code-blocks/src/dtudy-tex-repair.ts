import {
  LABELS, TEX_REPAIR_FAILURE_REASONS, checkSource, checkSvgSize, parseTexRepairFailure,
  type Language, type TexRepairFailureCategory,
} from "./contract.ts";
import { sanitizeSvg } from "./svg.ts";
import { boundTexError, classifyTexError, TexRenderError } from "./tex-diagnostics.ts";
import { TexRunner } from "./tex-runner.ts";

const MAX_TEX_REPAIR_ATTEMPTS = 2;

export interface TexRepairInput {
  hash: string;
  source: string;
  stderr: string;
  previousSource?: string;
  attempt: number;
}

export interface TexRepairOutput {
  hash?: string;
  source: string;
}

export type TexRunnerLike = Pick<TexRunner, "render" | "dispose">;

export interface RenderServiceOptions {
  initialRepairs?: Record<string, string>;
  loadRepairs?: () => Promise<Record<string, string>>;
  repairTex?: (input: TexRepairInput) => Promise<TexRepairOutput>;
  saveRepair?: (input: { hash: string; source: string }) => Promise<void>;
  deleteRepair?: (hash: string) => Promise<void>;
  createTexRunner?: () => TexRunnerLike;
  sanitizeOutput?: (output: string, label: string, language: Language) => Node;
}

/** Browser-safe SHA-256 hex digest using WebCrypto with a pure-JS fallback. */
export async function sha256HexBrowser(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256PureJs(bytes);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256PureJs(bytes: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0; h[1] = (h[1]! + b) >>> 0; h[2] = (h[2]! + c) >>> 0; h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0; h[5] = (h[5]! + f) >>> 0; h[6] = (h[6]! + g) >>> 0; h[7] = (h[7]! + hh) >>> 0;
  }
  return Array.from(h, x => x.toString(16).padStart(8, "0")).join("");
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("Rendering cancelled.", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Rendering cancelled.", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** Dtudy silent TeX repair orchestration with persistent sha256 repair cache. */
export class DtudyTexRepair {
  private readonly repairs = new Map<string, string>();
  private readonly inFlightRepairs = new Map<string, {
    waiters: number;
    controller: AbortController;
    promise: Promise<{ output: string; safe?: Node; repair: { hash: string; source: string } }>;
  }>();
  private readonly loadRepairsFn?: () => Promise<Record<string, string>>;
  private readonly repairTexFn?: (input: TexRepairInput) => Promise<TexRepairOutput>;
  private readonly saveRepairFn?: (input: { hash: string; source: string }) => Promise<void>;
  private readonly deleteRepairFn?: (hash: string) => Promise<void>;
  private readonly createTexRunnerFn: () => TexRunnerLike;
  private readonly sanitizeOutputFn: (output: string, label: string, language: Language) => Node;
  private repairsLoadPromise?: Promise<void>;
  private tex?: TexRunnerLike;

  constructor(
    options: RenderServiceOptions = {},
    private readonly isDisposed: () => boolean = () => false,
  ) {
    if (options.initialRepairs) this.setRepairs(options.initialRepairs);
    this.loadRepairsFn = options.loadRepairs;
    this.repairTexFn = options.repairTex;
    this.saveRepairFn = options.saveRepair;
    this.deleteRepairFn = options.deleteRepair;
    this.createTexRunnerFn = options.createTexRunner ?? (() =>
      new TexRunner(new URL("./assets/tex-worker.js", import.meta.url), new URL("./assets/tex/", import.meta.url)));
    this.sanitizeOutputFn = options.sanitizeOutput ?? sanitizeSvg;
  }

  setRepairs(repairs: Record<string, string>): void {
    for (const [hash, repairedSource] of Object.entries(repairs)) {
      if (typeof hash === "string" && hash.length > 0 && typeof repairedSource === "string" && repairedSource.trim().length > 0) {
        this.repairs.set(hash, repairedSource);
      }
    }
  }

  getCachedRepair(hash: string): string | undefined {
    return this.repairs.get(hash);
  }

  stopTex(): void {
    for (const entry of this.inFlightRepairs.values()) entry.controller.abort();
    this.inFlightRepairs.clear();
    this.tex?.dispose();
    this.tex = undefined;
  }

  admit(output: string, language: Language): Node {
    checkSvgSize(output);
    const label = language === "smiles" ? LABELS.chemicalStructures : language === "abc" ? LABELS.musicalNotation : LABELS.technicalDiagrams;
    return this.sanitizeOutputFn(output, label, language);
  }

  private ensureRepairsLoaded(): Promise<void> {
    if (!this.loadRepairsFn) return Promise.resolve();
    if (!this.repairsLoadPromise) {
      this.repairsLoadPromise = this.loadRepairsFn()
        .then(map => {
          if (!this.isDisposed() && map && typeof map === "object") {
            this.setRepairs(map);
          }
        })
        .catch(() => {
          // Allow rendering even if the repair dictionary cannot be loaded.
        });
    }
    return this.repairsLoadPromise;
  }

  private async compileAndAdmit(source: string, signal: AbortSignal): Promise<{ output: string; safe: Node }> {
    this.tex ??= this.createTexRunnerFn();
    const output = await this.tex.render(source, signal);
    if (this.isDisposed() || signal.aborted) throw new DOMException("Rendering cancelled.", "AbortError");
    try {
      return { output, safe: this.admit(output, "tikz") };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Rendered SVG was rejected by SVG admission.";
      throw new TexRenderError(boundTexError(message), "limit");
    }
  }

  private async forgetRepair(hash: string): Promise<void> {
    this.repairs.delete(hash);
    try { await this.deleteRepairFn?.(hash); } catch { /* A stale file entry is retried/removed on a later mount. */ }
  }

  async commitRepair(hash: string, source: string): Promise<void> {
    if (this.repairs.get(hash) === source) return;
    this.repairs.set(hash, source);
    try { await this.saveRepairFn?.({ hash, source }); }
    catch { /* The admitted render remains usable; persistence is best-effort. */ }
  }

  private repairFailure(originalError: unknown, category: TexRepairFailureCategory): Error {
    const original = originalError instanceof Error ? originalError.message : String(originalError);
    return new Error(`${original}\n${TEX_REPAIR_FAILURE_REASONS[category]}`);
  }

  async renderTikz(
    source: string,
    root: HTMLElement,
    signal: AbortSignal,
  ): Promise<{ output: string; safe: Node; repair?: { hash: string; source: string } }> {
    this.tex ??= this.createTexRunnerFn();
    const hash = await sha256HexBrowser(source);
    const cancelled = () => new DOMException("Rendering cancelled.", "AbortError");
    if (this.isDisposed() || signal.aborted) throw cancelled();
    await abortable(this.ensureRepairsLoaded(), signal);
    if (this.isDisposed() || signal.aborted) throw cancelled();

    const knownRepair = this.repairs.get(hash);
    if (knownRepair !== undefined) {
      try {
        return await this.compileAndAdmit(knownRepair, signal);
      } catch (knownError) {
        if (this.isDisposed() || signal.aborted || classifyTexError(knownError) === "cancelled") throw cancelled();
        const kind = classifyTexError(knownError);
        if (kind === "infrastructure") throw knownError;
        // A legacy/previous repair that no longer compiles or is rejected by
        // SVG admission is discarded before fresh repair attempts begin.
        await this.forgetRepair(hash);
        if (this.isDisposed() || signal.aborted) throw cancelled();
      }
    }

    let originalError: unknown;
    try {
      return await this.compileAndAdmit(source, signal);
    } catch (error) {
      if (this.isDisposed() || signal.aborted || classifyTexError(error) === "cancelled") throw cancelled();
      if (classifyTexError(error) !== "compile") throw error;
      originalError = error;
    }
    if (!this.repairTexFn) throw originalError;

    const status = document.createElement("p");
    status.className = "rich-code-blocks__status";
    status.setAttribute("role", "status");
    status.textContent = "正在修复图表语法…";
    root.prepend(status);

    let entry = this.inFlightRepairs.get(hash);
    if (!entry) {
      const controller = new AbortController();
      const promise = this.runRepairLoop(hash, source, originalError, controller.signal);
      entry = { waiters: 0, controller, promise };
      this.inFlightRepairs.set(hash, entry);
      const current = entry;
      promise.then(
        () => { if (this.inFlightRepairs.get(hash) === current) this.inFlightRepairs.delete(hash); },
        () => { if (this.inFlightRepairs.get(hash) === current) this.inFlightRepairs.delete(hash); },
      );
    }

    const activeEntry = entry;
    activeEntry.waiters++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeEntry.waiters--;
      if (activeEntry.waiters === 0) activeEntry.controller.abort();
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      const resolved = await abortable(activeEntry.promise, signal);
      if (this.isDisposed() || signal.aborted) throw cancelled();
      let safe: Node;
      if (resolved.safe !== undefined) {
        safe = resolved.safe;
        resolved.safe = undefined;
      } else {
        try {
          safe = this.admit(resolved.output, "tikz");
        } catch {
          throw this.repairFailure(originalError, "limit");
        }
      }
      return { output: resolved.output, safe, repair: resolved.repair };
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }

  private async runRepairLoop(
    hash: string,
    source: string,
    originalError: unknown,
    signal: AbortSignal,
  ): Promise<{ output: string; safe?: Node; repair: { hash: string; source: string } }> {
    const cancelled = () => new DOMException("Rendering cancelled.", "AbortError");
    let lastCompileError: unknown = originalError;
    let previousSource: string | undefined;
    for (let attempt = 1; attempt <= MAX_TEX_REPAIR_ATTEMPTS; attempt++) {
      if (this.isDisposed() || signal.aborted) throw cancelled();
      let repaired: TexRepairOutput;
      try {
        repaired = await abortable(this.repairTexFn!({
          hash,
          source,
          stderr: lastCompileError instanceof Error ? lastCompileError.message : String(lastCompileError),
          ...(previousSource ? { previousSource } : {}),
          attempt,
        }), signal);
      } catch (repairError) {
        if (this.isDisposed() || signal.aborted) throw cancelled();
        if (classifyTexError(repairError) === "cancelled") throw repairError;
        const code = parseTexRepairFailure(repairError);
        throw this.repairFailure(originalError, code ?? "unknown");
      }
      if (this.isDisposed() || signal.aborted) throw cancelled();
      if (!repaired || typeof repaired.source !== "string") throw this.repairFailure(originalError, "invalid-output");
      let candidate: string;
      try {
        checkSource("tikz", repaired.source);
        candidate = repaired.source;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        throw this.repairFailure(originalError, /exceeds/i.test(message) ? "too-large" : "invalid-output");
      }

      try {
        const admitted = await this.compileAndAdmit(candidate, signal);
        return { output: admitted.output, safe: admitted.safe, repair: { hash, source: candidate } };
      } catch (candidateError) {
        if (this.isDisposed() || signal.aborted) throw cancelled();
        const kind = classifyTexError(candidateError);
        if (kind === "cancelled") throw candidateError;
        if (kind === "compile") {
          lastCompileError = candidateError;
          previousSource = candidate;
          if (attempt === 2) throw this.repairFailure(originalError, "exhausted");
          continue;
        }
        if (kind === "limit") throw this.repairFailure(originalError, "limit");
        throw this.repairFailure(originalError, "infrastructure");
      }
    }
    throw this.repairFailure(originalError, "exhausted");
  }
}
