/** Focused checks for the final isolated-runner audit: browser sandbox opt-ins,
 * script launch env hygiene, and disabled host llama.cpp discovery. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createIsolatedRuntime } from "../scripts/lib/isolated-runtime.mjs";
import { isolatedBrowserArgs, isolatedBrowserEnv } from "../scripts/lib/isolated-browser.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function scriptFiles(directory: string): string[] {
	const files: string[] = [];
	for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const filename = path.join(directory, entry.name);
		if (entry.isDirectory()) files.push(...scriptFiles(filename));
		else if (/\.(?:mjs|ts)$/.test(entry.name)) files.push(filename);
	}
	return files;
}

describe("final isolated-runner audit", () => {
	it("browser helper never adds --no-sandbox implicitly and preserves explicit opt-ins", () => {
		const defaults = isolatedBrowserArgs();
		assert.equal(defaults.includes("--no-sandbox"), false);
		assert.ok(defaults.includes("--no-proxy-server"));
		assert.ok(defaults.some((arg) => arg.startsWith("--host-resolver-rules=")));

		const explicit = isolatedBrowserArgs(["--no-sandbox", "--no-proxy-server", "--custom=1"]);
		assert.equal(explicit.filter((arg) => arg === "--no-sandbox").length, 1);
		assert.equal(explicit.filter((arg) => arg === "--no-proxy-server").length, 1);
		assert.ok(explicit.includes("--custom=1"));

		const runtime = createIsolatedRuntime("dtudy-audit-browser");
		try {
			const env = isolatedBrowserEnv(runtime, { EXTRA: "synthetic" });
			assert.equal(env.HOME, runtime.env.HOME);
			assert.equal(env.LH_ISOLATED_RUNTIME, "1");
			assert.equal(env.EXTRA, "synthetic");
			assert.equal("EXTRA" in runtime.env, false);
		} finally {
			runtime.cleanup();
		}
	});

	it("scripts never fake a Personal System port", () => {
		for (const filename of scriptFiles(path.join(REPO_ROOT, "scripts"))) {
			const source = fs.readFileSync(filename, "utf8");
			assert.doesNotMatch(source, /PERSONAL_SYSTEM_PORT\s*:/, path.relative(REPO_ROOT, filename));
		}
	});

	it("isolated llama discovery skips implicit /data paths but explicit synthetic fixtures still work", () => {
		const runtime = createIsolatedRuntime("dtudy-audit-llama");
		try {
			const fixture = path.join(runtime.root, "llama-fixture");
			const binDir = path.join(fixture, "bin");
			const modelDir = path.join(fixture, "models");
			const nested = path.join(modelDir, "org");
			fs.mkdirSync(binDir, { recursive: true });
			fs.mkdirSync(nested, { recursive: true });
			const fakeBinary = path.join(binDir, "llama-server");
			const fakeModel = path.join(nested, "nomic-embed-text-v1.5.gguf");
			fs.writeFileSync(fakeBinary, "#!/bin/sh\nexit 0\n");
			fs.writeFileSync(fakeModel, "synthetic fixture model");

			const script = `
				import assert from "node:assert/strict";
				const { detectLocalLlamaEnvironment, createLlamaEmbedClient } = await import("./src/store/llama-embed.ts");
				const implicit = detectLocalLlamaEnvironment();
				assert.equal(process.env.LH_ISOLATED_RUNTIME, "1");
				assert.equal(implicit.binaryPath, null);
				assert.deepEqual(implicit.candidateModels, []);
				assert.equal(implicit.modelPath, null);
				assert.equal(JSON.stringify(implicit).includes("/data/"), false);
				const explicit = detectLocalLlamaEnvironment({
					binaryCandidates: [process.env.LLAMA_AUDIT_BINARY],
					modelDirs: [process.env.LLAMA_AUDIT_MODELS],
				});
				assert.equal(explicit.binaryPath, process.env.LLAMA_AUDIT_BINARY);
				assert.equal(explicit.modelPath, process.env.LLAMA_AUDIT_MODEL);
				const client = createLlamaEmbedClient({ mode: "managed" });
				assert.equal(await client.isAvailable(), false);
				await assert.rejects(() => client.embedTexts(["synthetic"]), /not available/i);
				await client.dispose?.();
				console.log(JSON.stringify({ implicit, explicit }));
			`;
			const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
				cwd: REPO_ROOT,
				env: {
					...runtime.env,
					LLAMA_AUDIT_BINARY: fakeBinary,
					LLAMA_AUDIT_MODELS: modelDir,
					LLAMA_AUDIT_MODEL: fakeModel,
				},
				encoding: "utf8",
				timeout: 30_000,
			});
			assert.equal(result.status, 0, `child failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
			const parsed = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as {
				implicit: { binaryPath: null; modelPath: null; candidateModels: string[] };
				explicit: { binaryPath: string; modelPath: string };
			};
			assert.equal(parsed.implicit.binaryPath, null);
			assert.deepEqual(parsed.implicit.candidateModels, []);
			assert.equal(parsed.explicit.binaryPath, fakeBinary);
			assert.equal(parsed.explicit.modelPath, fakeModel);
		} finally {
			runtime.cleanup();
		}
	});
});
