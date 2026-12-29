/**
 * Night/idle local `/data/llama.cpp` embedding adapter (`EmbeddingClientPort`).
 *
 * Never spawns any process at module load. Only connects to a configured HTTP
 * `/embedding` endpoint or launches the local `/data/llama.cpp` server on
 * demand when `embedTexts()` is explicitly invoked, and supports graceful
 * process shutdown via `dispose()`.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { isBuildInert, isIsolatedRuntime } from "../../config.ts";
import type { EmbeddingClientPort, EmbeddingRequestOptions } from "../core/ports.ts";

export type LlamaEmbedMode = "auto" | "managed" | "endpoint";

export interface LlamaEmbedConfig {
	mode: LlamaEmbedMode;
	endpointUrl?: string;
	serverBinaryPath?: string;
	modelPath?: string;
	extraArgs?: string[];
	batchSize?: number;
}

export interface LlamaDetectedEnvironment {
	binaryPath: string | null;
	modelPath: string | null;
	candidateModels: string[];
}

export interface LlamaEmbedTransport {
	checkHealth(endpointUrl: string, signal?: AbortSignal): Promise<boolean>;
	embedBatch(
		endpointUrl: string,
		texts: ReadonlyArray<string>,
		options?: EmbeddingRequestOptions,
	): Promise<Float32Array[]>;
}

export interface LlamaEmbedClientOptions {
	mode?: LlamaEmbedMode;
	endpointUrl?: string;
	serverBinaryPath?: string;
	modelPath?: string;
	startupTimeoutMs?: number;
	shutdownTimeoutMs?: number;
	defaultBatchSize?: number;
	extraArgs?: string[];
	transport?: LlamaEmbedTransport;
}

const IMPLICIT_BINARY_PATHS = ["/data/llama.cpp/build/bin/llama-server", "/data/llama.cpp/llama-server"];
const DEFAULT_MODEL_DIRS = ["/data/models", "/data/llama.cpp/models"];
const EMBED_MODEL_NAME_RE = /embed|bge|nomic|e5|gte|jina/i;

/** Host `/data` llama.cpp discovery is a normal-install convenience only. */
function implicitHostDiscoveryEnabled(): boolean {
	return !isIsolatedRuntime() && !isBuildInert();
}

const STDERR_TAIL_BYTES = 2048;

function isExistingFile(filePath: string): boolean {
	try {
		return fs.statSync(/* turbopackIgnore: true */ filePath).isFile();
	} catch {
		return false;
	}
}

function collectGgufModels(dir: string, depth: number, seen: Set<string>, out: string[]): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(/* turbopackIgnore: true */ dir, { withFileTypes: true });
	} catch {
		return;
	}

	for (const entry of entries) {
		const fullPath = path.join(/* turbopackIgnore: true */ dir, entry.name);
		let isDir = entry.isDirectory();
		let isFile = entry.isFile();
		if (entry.isSymbolicLink()) {
			try {
				const st = fs.statSync(/* turbopackIgnore: true */ fullPath);
				isDir = st.isDirectory();
				isFile = st.isFile();
			} catch {
				continue;
			}
		}
		if (isDir) {
			if (depth < 2) {
				collectGgufModels(fullPath, depth + 1, seen, out);
			}
			continue;
		}
		if (!isFile) continue;
		const lower = entry.name.toLowerCase();
		if (!lower.endsWith(".gguf")) continue;
		if (lower.startsWith("ggml-vocab-") || lower.startsWith("mmproj-")) continue;
		if (!seen.has(fullPath)) {
			seen.add(fullPath);
			out.push(fullPath);
		}
	}
}

/**
 * Probes local `llama-server` binary candidates and `.gguf` model directories
 * (up to depth 2), ranking embedding-named models before general chat models.
 * Isolated tests and inert production builds skip the implicit `/data` paths;
 * explicit candidates/options and explicit fixture env paths still work.
 */
export function detectLocalLlamaEnvironment(opts?: {
	binaryCandidates?: string[];
	modelDirs?: string[];
}): LlamaDetectedEnvironment {
	const implicit = implicitHostDiscoveryEnabled();
	const rawBinaryCandidates = opts?.binaryCandidates ?? [
		process.env.LH_LLAMA_SERVER_BIN,
		...(implicit ? IMPLICIT_BINARY_PATHS : []),
	];
	let binaryPath: string | null = null;
	for (const candidate of rawBinaryCandidates) {
		const trimmed = candidate?.trim();
		if (!trimmed) continue;
		if (isExistingFile(trimmed)) {
			binaryPath = trimmed;
			break;
		}
	}

	const modelDirs = opts?.modelDirs ?? (implicit ? DEFAULT_MODEL_DIRS : []);
	const seen = new Set<string>();
	const candidateModels: string[] = [];
	for (const dir of modelDirs) {
		const trimmed = dir?.trim();
		if (!trimmed) continue;
		collectGgufModels(trimmed, 0, seen, candidateModels);
	}

	candidateModels.sort((a, b) => {
		const aEmbed = EMBED_MODEL_NAME_RE.test(path.basename(/* turbopackIgnore: true */ a)) ? 0 : 1;
		const bEmbed = EMBED_MODEL_NAME_RE.test(path.basename(/* turbopackIgnore: true */ b)) ? 0 : 1;
		if (aEmbed !== bEmbed) return aEmbed - bEmbed;
		return a.localeCompare(b);
	});

	return {
		binaryPath,
		modelPath: candidateModels[0] ?? null,
		candidateModels,
	};
}

function getFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.unref();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = addr && typeof addr === "object" ? addr.port : 0;
			srv.close((err) => {
				if (err) reject(err);
				else resolve(port);
			});
		});
		srv.on("error", reject);
	});
}

function toFloat32Vector(raw: unknown): Float32Array {
	if (raw instanceof Float32Array) return raw;
	if (!Array.isArray(raw)) {
		throw new Error("Invalid llama.cpp embedding response: expected numeric array.");
	}
	// Some llama.cpp builds wrap token/batch embeddings as [[...]].
	const flat = Array.isArray(raw[0]) ? raw[0] : raw;
	const out = new Float32Array(flat.length);
	for (let i = 0; i < flat.length; i++) {
		out[i] = Number(flat[i] ?? 0);
	}
	return out;
}

function extractLegacyEmbeddingVector(payload: unknown): Float32Array {
	if (Array.isArray(payload)) {
		const first = payload[0];
		if (
			first &&
			typeof first === "object" &&
			!Array.isArray(first) &&
			"embedding" in first &&
			(first as { embedding?: unknown }).embedding !== undefined
		) {
			return toFloat32Vector((first as { embedding: unknown }).embedding);
		}
		throw new Error("llama.cpp /embedding array response missing `embedding` field.");
	}

	if (payload && typeof payload === "object") {
		const obj = payload as {
			embedding?: unknown;
			data?: Array<{ embedding?: unknown }>;
		};
		if (obj.embedding !== undefined) {
			return toFloat32Vector(obj.embedding);
		}
		if (Array.isArray(obj.data) && obj.data[0]?.embedding !== undefined) {
			return toFloat32Vector(obj.data[0].embedding);
		}
	}

	throw new Error("llama.cpp /embedding response missing `embedding` field.");
}

function createDefaultTransport(): LlamaEmbedTransport {
	return {
		async checkHealth(endpointUrl: string, signal?: AbortSignal): Promise<boolean> {
			try {
				const base = endpointUrl.replace(/\/+$/, "");
				const res = await fetch(`${base}/health`, { method: "GET", signal });
				return res.ok;
			} catch {
				return false;
			}
		},

		async embedBatch(
			endpointUrl: string,
			texts: ReadonlyArray<string>,
			options?: EmbeddingRequestOptions,
		): Promise<Float32Array[]> {
			if (texts.length === 0) return [];
			const base = endpointUrl.replace(/\/+$/, "");

			// Prefer modern OpenAI-compatible batch `/v1/embeddings`, falling back to
			// legacy `/embedding` on 404/405/501.
			const v1Res = await fetch(`${base}/v1/embeddings`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					input: texts,
					...(options?.model ? { model: options.model } : {}),
				}),
				signal: options?.signal,
			});

			if (v1Res.ok) {
				const json = (await v1Res.json()) as {
					data?: Array<{ index?: number; embedding?: unknown }>;
				};
				if (!Array.isArray(json.data)) {
					throw new Error("llama.cpp /v1/embeddings response missing `data` array.");
				}
				const sorted = json.data
					.map((item, pos) => ({ item, pos }))
					.sort((a, b) => (a.item.index ?? a.pos) - (b.item.index ?? b.pos));
				if (sorted.length !== texts.length) {
					throw new Error(
						`llama.cpp /v1/embeddings returned ${sorted.length} embeddings for ${texts.length} inputs.`,
					);
				}
				return sorted.map(({ item }) => {
					if (item.embedding === undefined) {
						throw new Error("llama.cpp /v1/embeddings item missing `embedding` field.");
					}
					return toFloat32Vector(item.embedding);
				});
			}

			if (v1Res.status !== 404 && v1Res.status !== 405 && v1Res.status !== 501) {
				throw new Error(`llama.cpp /v1/embeddings failed with HTTP ${v1Res.status}`);
			}

			const out: Float32Array[] = [];
			for (const text of texts) {
				const res = await fetch(`${base}/embedding`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						content: text,
						...(options?.model ? { model: options.model } : {}),
					}),
					signal: options?.signal,
				});
				if (!res.ok) {
					throw new Error(`llama.cpp /embedding failed with HTTP ${res.status}`);
				}
				const json: unknown = await res.json();
				out.push(extractLegacyEmbeddingVector(json));
			}

			return out;
		},
	};
}

/**
 * Creates a lazy `EmbeddingClientPort` backed by `/data/llama.cpp` or a
 * configured HTTP `/v1/embeddings` / `/embedding` endpoint.
 */
export function createLlamaEmbedClient(
	options: LlamaEmbedClientOptions = {},
): EmbeddingClientPort {
	const transport = options.transport ?? createDefaultTransport();
	const mode: LlamaEmbedMode = options.mode ?? "auto";
	const startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
	const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 3_000;
	const defaultBatchSize = Math.max(1, options.defaultBatchSize ?? 32);

	let managedChild: ChildProcess | null = null;
	let managedUrl: string | null = null;
	let startingPromise: Promise<string> | null = null;

	function resolveTargets(): {
		effectiveEndpoint: string | null;
		resolvedBinary: string | null;
		resolvedModel: string | null;
	} {
		const optEndpoint = options.endpointUrl?.trim() || undefined;
		const envEndpoint = process.env.LH_LLAMA_EMBED_URL?.trim() || undefined;
		const optBinary = options.serverBinaryPath?.trim() || undefined;
		const optModel = options.modelPath?.trim() || undefined;
		const envModel = process.env.LH_LLAMA_EMBED_MODEL?.trim() || undefined;

		if (mode === "endpoint") {
			return {
				effectiveEndpoint: optEndpoint ?? envEndpoint ?? null,
				resolvedBinary: null,
				resolvedModel: null,
			};
		}

		if (mode === "auto") {
			const effectiveEndpoint = optEndpoint ?? envEndpoint ?? null;
			if (effectiveEndpoint) {
				return {
					effectiveEndpoint,
					resolvedBinary: null,
					resolvedModel: null,
				};
			}
		}

		const detected = !optBinary || (!optModel && !envModel)
			? detectLocalLlamaEnvironment()
			: null;
		const resolvedBinary = optBinary
			? isExistingFile(optBinary)
				? optBinary
				: null
			: (detected?.binaryPath ?? null);
		const candidateModel = optModel ?? envModel ?? detected?.modelPath ?? null;
		const resolvedModel = candidateModel && isExistingFile(candidateModel)
			? candidateModel
			: null;

		return {
			effectiveEndpoint: null,
			resolvedBinary,
			resolvedModel,
		};
	}

	async function waitForReady(
		url: string,
		getStderrTail: () => string,
		getSpawnError: () => Error | null,
		signal?: AbortSignal,
	): Promise<void> {
		const deadline = Date.now() + startupTimeoutMs;
		while (Date.now() < deadline) {
			if (signal?.aborted) throw new Error("llama.cpp startup aborted");
			const spawnErr = getSpawnError();
			if (spawnErr) {
				const tail = getStderrTail();
				throw new Error(
					`llama.cpp server failed to start: ${spawnErr.message}${tail ? ` (${tail})` : ""}`,
				);
			}
			if (managedChild && managedChild.exitCode !== null) {
				const tail = getStderrTail();
				throw new Error(
					`llama.cpp server exited early with code ${managedChild.exitCode}${tail ? `: ${tail}` : ""}`,
				);
			}
			if (await transport.checkHealth(url, signal)) {
				return;
			}
			await new Promise((r) => setTimeout(r, 100));
		}
		const tail = getStderrTail();
		throw new Error(
			`llama.cpp server did not become healthy within ${startupTimeoutMs}ms${tail ? `: ${tail}` : ""}`,
		);
	}

	function isCudaOomError(message: string): boolean {
		return /cudaMalloc failed|out of memory|failed to allocate CUDA|failed to allocate buffer for kv cache/i.test(
			message,
		);
	}

	function replaceNglWithCpu(extraArgs: ReadonlyArray<string>): string[] | null {
		const next = [...extraArgs];
		let found = false;
		let changed = false;
		for (let i = 0; i < next.length; i++) {
			const arg = next[i]!;
			if ((arg === "-ngl" || arg === "--n-gpu-layers") && i + 1 < next.length) {
				found = true;
				if (next[i + 1] !== "0") {
					next[i + 1] = "0";
					changed = true;
				}
				i += 1;
			} else if (arg.startsWith("--n-gpu-layers=")) {
				found = true;
				if (arg !== "--n-gpu-layers=0") {
					next[i] = "--n-gpu-layers=0";
					changed = true;
				}
			}
		}
		if (!found) {
			next.push("-ngl", "0");
			return next;
		}
		return changed ? next : null;
	}

	async function launchManagedServer(
		resolvedBinary: string,
		resolvedModel: string,
		extraArgs: ReadonlyArray<string>,
		signal?: AbortSignal,
	): Promise<string> {
		const port = await getFreePort();
		const url = `http://127.0.0.1:${port}`;
		const args = [
			"--host",
			"127.0.0.1",
			"--port",
			String(port),
			"--model",
			resolvedModel,
			"--embedding",
			...extraArgs,
		];

		const child = spawn(/*turbopackIgnore: true*/ resolvedBinary, args, {
			stdio: ["ignore", "ignore", "pipe"],
			windowsHide: true,
		});
		let stderrTail = "";
		let spawnError: Error | null = null;
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderrTail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (stderrTail.length > STDERR_TAIL_BYTES) {
				stderrTail = stderrTail.slice(-STDERR_TAIL_BYTES);
			}
		});
		child.once("error", (err) => {
			spawnError = err;
		});

		managedChild = child;
		managedUrl = url;
		child.once("exit", () => {
			if (managedChild === child) {
				managedChild = null;
				managedUrl = null;
			}
		});

		try {
			await waitForReady(
				url,
				() => stderrTail.trim(),
				() => spawnError,
				signal,
			);
			return url;
		} catch (err) {
			await stopManagedChild();
			throw err;
		}
	}

	async function ensureEndpoint(signal?: AbortSignal): Promise<string> {
		const { effectiveEndpoint, resolvedBinary, resolvedModel } = resolveTargets();
		if (effectiveEndpoint) return effectiveEndpoint;
		if (mode === "endpoint") {
			throw new Error(
				"llama.cpp embedding endpoint is not available (configure endpointUrl or LH_LLAMA_EMBED_URL).",
			);
		}
		if (managedUrl && managedChild && managedChild.exitCode === null) return managedUrl;
		if (startingPromise) return startingPromise;

		startingPromise = (async () => {
			if (!resolvedBinary || !resolvedModel) {
				throw new Error(
					"llama.cpp embedding endpoint/binary is not available (configure LH_LLAMA_EMBED_URL or /data/llama.cpp binary + model).",
				);
			}

			const initialExtraArgs = [...(options.extraArgs ?? [])];
			try {
				return await launchManagedServer(resolvedBinary, resolvedModel, initialExtraArgs, signal);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const cpuArgs = isCudaOomError(message) ? replaceNglWithCpu(initialExtraArgs) : null;
				if (!cpuArgs || signal?.aborted) throw err;
				console.warn(
					"[llama-embed] CUDA OOM detected while launching llama-server; retrying once on CPU (-ngl 0).",
				);
				return await launchManagedServer(resolvedBinary, resolvedModel, cpuArgs, signal);
			} finally {
				startingPromise = null;
			}
		})();

		return startingPromise;
	}

	async function stopManagedChild(): Promise<void> {
		const child = managedChild;
		managedChild = null;
		managedUrl = null;
		if (!child || child.exitCode !== null) return;

		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				resolve();
			};
			child.once("exit", finish);
			try {
				child.kill("SIGTERM");
			} catch {
				finish();
				return;
			}
			const timer = setTimeout(() => {
				if (child.exitCode === null) {
					try {
						child.kill("SIGKILL");
					} catch {
						// Ignore kill errors on already-exited child.
					}
				}
				finish();
			}, shutdownTimeoutMs);
			timer.unref?.();
		});
	}

	return {
		async isAvailable(): Promise<boolean> {
			const { effectiveEndpoint, resolvedBinary, resolvedModel } = resolveTargets();
			if (effectiveEndpoint) {
				return true;
			}
			return Boolean(resolvedBinary && resolvedModel);
		},

		async embedTexts(
			texts: ReadonlyArray<string>,
			reqOptions: EmbeddingRequestOptions = {},
		): Promise<Float32Array[]> {
			if (texts.length === 0) return [];
			const url = await ensureEndpoint(reqOptions.signal);
			const batchSize = Math.max(1, reqOptions.batchSize ?? defaultBatchSize);
			const results: Float32Array[] = [];

			for (let offset = 0; offset < texts.length; offset += batchSize) {
				if (reqOptions.signal?.aborted) {
					throw new Error("Embedding batch aborted");
				}
				const slice = texts.slice(offset, offset + batchSize);
				const vectors = await transport.embedBatch(url, slice, reqOptions);
				results.push(...vectors);
			}

			return results;
		},

		async dispose(): Promise<void> {
			await stopManagedChild();
		},
	};
}

export const llamaEmbedClient: EmbeddingClientPort = createLlamaEmbedClient();
