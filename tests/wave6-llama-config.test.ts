import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

// Set LH_DATA_DIR before importing server/store/route modules (birth-stamp discipline).
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-wave6-llama-"));
const TMP_DATA = path.join(TMP_ROOT, "data");
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");

const {
	createLlamaEmbedClient,
	detectLocalLlamaEnvironment,
} = await import("../src/store/llama-embed.ts");
const { stores } = await import("../src/server/stores.ts");
const { stopMaintenanceScheduler } = await import("../src/server/maintenance-scheduler.ts");
const maintenanceRoute = await import("../app/api/maintenance/route.ts");

function startMockServer(
	handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
	return new Promise((resolve, reject) => {
		const srv = http.createServer((req, res) => {
			let body = "";
			req.setEncoding("utf8");
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => handler(req, body, res));
		});
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			if (!addr || typeof addr !== "object") {
				reject(new Error("Failed to bind mock HTTP server"));
				return;
			}
			resolve({
				url: `http://127.0.0.1:${addr.port}`,
				close: () =>
					new Promise<void>((resClose, rejClose) => {
						srv.close((err) => (err ? rejClose(err) : resClose()));
					}),
			});
		});
	});
}

after(async () => {
	stopMaintenanceScheduler();
	await stores.derivedIndex.close();
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe("Wave 6A: Local llama.cpp discovery, embedding transport, and maintenance config", () => {
	it("detectLocalLlamaEnvironment scans up to depth 2, excludes vocab/mmproj, and prefers embedding models", () => {
		const envRoot = path.join(TMP_ROOT, "detect-env");
		const binDir = path.join(envRoot, "llama.cpp", "build", "bin");
		const modelsDir = path.join(envRoot, "models");
		const nestedDir = path.join(modelsDir, "org", "repo");
		const tooDeepDir = path.join(nestedDir, "deep");

		fs.mkdirSync(binDir, { recursive: true });
		fs.mkdirSync(nestedDir, { recursive: true });
		fs.mkdirSync(tooDeepDir, { recursive: true });

		const fakeBin = path.join(binDir, "llama-server");
		fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");

		fs.writeFileSync(path.join(modelsDir, "ggml-vocab-qwen.gguf"), "vocab");
		fs.writeFileSync(path.join(modelsDir, "mmproj-model-f16.gguf"), "mmproj");
		fs.writeFileSync(path.join(modelsDir, "aaaa-chat-7b.gguf"), "chat");
		fs.writeFileSync(path.join(nestedDir, "nomic-embed-text-v1.5.Q8_0.gguf"), "embed");
		fs.writeFileSync(path.join(modelsDir, "bge-small-en-v1.5.gguf"), "embed2");
		fs.writeFileSync(path.join(tooDeepDir, "embed-too-deep.gguf"), "deep");
		fs.writeFileSync(path.join(modelsDir, "notes.txt"), "ignore");

		const detected = detectLocalLlamaEnvironment({
			binaryCandidates: [path.join(envRoot, "missing-bin"), fakeBin],
			modelDirs: [modelsDir, path.join(envRoot, "missing-models-dir")],
		});

		assert.equal(detected.binaryPath, fakeBin);
		assert.ok(detected.candidateModels.every((m) => !path.basename(m).startsWith("ggml-vocab-")));
		assert.ok(detected.candidateModels.every((m) => !path.basename(m).startsWith("mmproj-")));
		assert.ok(!detected.candidateModels.some((m) => m.endsWith("embed-too-deep.gguf")));
		assert.equal(detected.candidateModels.length, 3);
		// Embedding models rank ahead of chat model despite "aaaa-" prefix.
		assert.equal(path.basename(detected.modelPath!), "bge-small-en-v1.5.gguf");
		assert.equal(path.basename(detected.candidateModels[2]!), "aaaa-chat-7b.gguf");
	});

	it("createLlamaEmbedClient supports custom transport and mode semantics (endpoint vs managed)", async () => {
		const calls: string[] = [];
		const client = createLlamaEmbedClient({
			mode: "endpoint",
			endpointUrl: "http://127.0.0.1:18080",
			transport: {
				async checkHealth() {
					return false;
				},
				async embedBatch(url, texts) {
					calls.push(`${url}:${texts.join(",")}`);
					return texts.map((_, i) => new Float32Array([i + 1, 0.5]));
				},
			},
		});

		// Endpoint mode is available when effectiveEndpoint is non-empty.
		assert.equal(await client.isAvailable(), true);
		const vecs = await client.embedTexts(["hello", "world"]);
		assert.equal(vecs.length, 2);
		assert.deepEqual(Array.from(vecs[0]!), [1, 0.5]);
		assert.deepEqual(calls, ["http://127.0.0.1:18080:hello,world"]);

		// Endpoint mode without URL refuses without attempting local binary spawn.
		const prevUrl = process.env.LH_LLAMA_EMBED_URL;
		delete process.env.LH_LLAMA_EMBED_URL;
		try {
			const noUrlEndpointClient = createLlamaEmbedClient({
				mode: "endpoint",
				endpointUrl: "",
			});
			assert.equal(await noUrlEndpointClient.isAvailable(), false);
			await assert.rejects(() => noUrlEndpointClient.embedTexts(["probe"]), /not available/i);

			// Managed mode ignores LH_LLAMA_EMBED_URL and checks local binary + model.
			process.env.LH_LLAMA_EMBED_URL = "http://127.0.0.1:18080";
			const managedMissing = createLlamaEmbedClient({
				mode: "managed",
				serverBinaryPath: path.join(TMP_ROOT, "no-such-llama-server"),
				modelPath: path.join(TMP_ROOT, "no-such-model.gguf"),
			});
			assert.equal(await managedMissing.isAvailable(), false);
		} finally {
			if (prevUrl !== undefined) process.env.LH_LLAMA_EMBED_URL = prevUrl;
			else delete process.env.LH_LLAMA_EMBED_URL;
		}
	});

	it("default transport parses /v1/embeddings (sorted by index) and falls back to /embedding array payloads", async () => {
		// 1. Modern OpenAI-compatible /v1/embeddings endpoint with unsorted index order.
		const modernSrv = await startMockServer((req, body, res) => {
			if (req.url === "/v1/embeddings" && req.method === "POST") {
				const parsed = JSON.parse(body) as { input: string[]; model?: string };
				assert.deepEqual(parsed.input, ["first", "second"]);
				assert.equal(parsed.model, "nomic-v1.5");
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						data: [
							{ index: 1, embedding: [0.2, 0.8] },
							{ index: 0, embedding: [0.9, 0.1] },
						],
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});

		try {
			const client = createLlamaEmbedClient({
				mode: "endpoint",
				endpointUrl: modernSrv.url,
			});
			const vectors = await client.embedTexts(["first", "second"], { model: "nomic-v1.5" });
			assert.equal(vectors.length, 2);
			assert.ok(Math.abs(vectors[0]![0]! - 0.9) < 1e-6);
			assert.ok(Math.abs(vectors[1]![0]! - 0.2) < 1e-6);
		} finally {
			await modernSrv.close();
		}

		// 2. Legacy /embedding fallback on HTTP 404 from /v1/embeddings, returning array-wrapped number[][].
		const legacySrv = await startMockServer((req, body, res) => {
			if (req.url === "/v1/embeddings") {
				res.writeHead(404);
				res.end("Not Found");
				return;
			}
			if (req.url === "/embedding" && req.method === "POST") {
				const parsed = JSON.parse(body) as { content: string };
				const vec = parsed.content === "alpha" ? [[1, 2, 3]] : [4, 5, 6];
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify([{ index: 0, embedding: vec }]));
				return;
			}
			res.writeHead(404);
			res.end();
		});

		try {
			const client = createLlamaEmbedClient({
				mode: "endpoint",
				endpointUrl: legacySrv.url,
			});
			const vectors = await client.embedTexts(["alpha", "beta"]);
			assert.equal(vectors.length, 2);
			assert.deepEqual(Array.from(vectors[0]!), [1, 2, 3]);
			assert.deepEqual(Array.from(vectors[1]!), [4, 5, 6]);
		} finally {
			await legacySrv.close();
		}
	});

	it("GET/POST /api/maintenance persists llamaEmbed config and executes test_llama validation + live probe", async () => {
		const initialRes = await maintenanceRoute.GET();
		assert.equal(initialRes.status, 200);
		const initialBody = (await initialRes.json()) as {
			llamaDetected: { binaryPath: string | null; modelPath: string | null; candidateModels: string[] };
			llamaResolved: { mode: string; endpointUrl: string | null; binaryPath: string | null; modelPath: string | null };
		};
		assert.ok(Array.isArray(initialBody.llamaDetected.candidateModels));
		assert.equal(initialBody.llamaResolved.mode, "auto");

		// Invalid config rejected with 400.
		const invalidCfgRes = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "update_config",
					llamaEmbed: { mode: "endpoint", endpointUrl: "not-a-valid-url" },
				}),
			}),
		);
		assert.equal(invalidCfgRes.status, 400);

		// test_llama fails cleanly with 400 when endpoint mode has no URL.
		const missingEndpointProbe = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "test_llama",
					llamaEmbed: { mode: "endpoint", endpointUrl: "" },
				}),
			}),
		);
		assert.equal(missingEndpointProbe.status, 400);
		const missingBody = (await missingEndpointProbe.json()) as { error: string; code?: string };
		assert.equal(missingBody.code, "llama_not_configured");

		// test_llama fails cleanly with 400 when managed mode points to missing binary/model.
		const missingManagedProbe = await maintenanceRoute.POST(
			new Request("http://localhost/api/maintenance", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "test_llama",
					llamaEmbed: {
						mode: "managed",
						serverBinaryPath: path.join(TMP_ROOT, "missing-bin"),
						modelPath: path.join(TMP_ROOT, "missing-model.gguf"),
					},
				}),
			}),
		);
		assert.equal(missingManagedProbe.status, 400);

		// Live probe & config persistence against local mock server.
		const probeSrv = await startMockServer((req, body, res) => {
			if (req.url === "/v1/embeddings" && req.method === "POST") {
				const parsed = JSON.parse(body) as { input: string[] };
				assert.deepEqual(parsed.input, ["Cognitive Harness local embedding probe"]);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }] }));
				return;
			}
			res.writeHead(404);
			res.end();
		});

		try {
			const updateRes = await maintenanceRoute.POST(
				new Request("http://localhost/api/maintenance", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						action: "update_config",
						llamaEmbed: {
							mode: "endpoint",
							endpointUrl: probeSrv.url,
							extraArgs: ["-ngl", "all", "--ctx-size", "2048"],
							batchSize: 16,
						},
					}),
				}),
			);
			assert.equal(updateRes.status, 200);
			const updateBody = (await updateRes.json()) as {
				ok: boolean;
				config: { llamaEmbed?: { mode: string; endpointUrl?: string; batchSize?: number } };
			};
			assert.equal(updateBody.ok, true);
			assert.equal(updateBody.config.llamaEmbed?.mode, "endpoint");
			assert.equal(updateBody.config.llamaEmbed?.endpointUrl, probeSrv.url);
			assert.equal(updateBody.config.llamaEmbed?.batchSize, 16);

			const persistedRaw = JSON.parse(
				fs.readFileSync(path.join(TMP_DATA, "maintenance-state.json"), "utf-8"),
			) as { config: { llamaEmbed?: { mode: string; endpointUrl?: string } } };
			assert.equal(persistedRaw.config.llamaEmbed?.mode, "endpoint");
			assert.equal(persistedRaw.config.llamaEmbed?.endpointUrl, probeSrv.url);

			const statusAfterRes = await maintenanceRoute.GET();
			assert.equal(statusAfterRes.status, 200);
			const statusAfter = (await statusAfterRes.json()) as {
				llamaConfigured: boolean;
				llamaResolved: { mode: string; endpointUrl: string | null };
				config: { llamaEmbed?: { mode: string; endpointUrl?: string } };
			};
			assert.equal(statusAfter.llamaConfigured, true);
			assert.equal(statusAfter.llamaResolved.mode, "endpoint");
			assert.equal(statusAfter.llamaResolved.endpointUrl, probeSrv.url);
			assert.equal(statusAfter.config.llamaEmbed?.endpointUrl, probeSrv.url);

			const liveProbeRes = await maintenanceRoute.POST(
				new Request("http://localhost/api/maintenance", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ action: "test_llama" }),
				}),
			);
			assert.equal(liveProbeRes.status, 200);
			const liveProbeBody = (await liveProbeRes.json()) as {
				ok: boolean;
				dimensions: number;
				latencyMs: number;
				resolved: { mode: string; endpointUrl: string | null };
			};
			assert.equal(liveProbeBody.ok, true);
			assert.equal(liveProbeBody.dimensions, 4);
			assert.equal(typeof liveProbeBody.latencyMs, "number");
			assert.equal(liveProbeBody.resolved.mode, "endpoint");
			assert.equal(liveProbeBody.resolved.endpointUrl, probeSrv.url);
		} finally {
			await probeSrv.close();
		}
	});
});
