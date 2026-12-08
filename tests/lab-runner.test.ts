/**
 * Tests for Track A `LabRunner` (`src/store/lab-runner.ts`), `stores.labRunner`,
 * cross-platform safety guards, two-phase execution, RSS kill, stale locks,
 * and 5-second scientific/ML probe templates.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-lab-runner-test-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");
process.env.OPENAI_API_KEY = "sk-should-never-leak-into-lab";
process.env.AWS_SECRET_ACCESS_KEY = "aws-secret-should-never-leak";

const config = await import("../config.ts");
const {
	buildPythonProbeHarness,
	createLabRunner,
	generateScientificProbeSnippet,
	normalizeLabRelativePath,
} = await import("../src/store/lab-runner.ts");
const { stores } = await import("../src/server/stores.ts");

after(async () => {
	await stores.derivedIndex.close();
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

function makeWorkspace(name: string): string {
	const dir = path.join(TMP_DATA, "workspaces", name);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

describe("LabRunner path containment and environment sanitization", () => {
	it("rejects path traversal, absolute paths, outside-allowlist files, and symlink escapes", async () => {
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, allowBwrap: false });
		const ws = makeWorkspace("path-safety");
		const outsideFile = path.join(TMP_DATA, "outside-secret.txt");
		fs.writeFileSync(outsideFile, "secret", "utf8");

		assert.throws(() => normalizeLabRelativePath("../escape.py"), /traversal/);
		assert.throws(() => normalizeLabRelativePath("/etc/passwd"), /relative/);
		assert.throws(() => normalizeLabRelativePath("C:\\Windows\\win.ini"), /relative/);

		await assert.rejects(
			runner.runLab({
				labId: "../bad",
				depHash: "v1",
				language: "python",
				workspaceDir: ws,
				editablePaths: ["solution.py"],
				testCommand: [process.execPath, "-e", "process.exit(0)"],
			}),
			/safe path segment/,
		);

		await assert.rejects(
			runner.runLab({
				labId: "lab-path-1",
				depHash: "v1",
				language: "python",
				workspaceDir: ws,
				editablePaths: ["solution.py"],
				files: { "tests/forbidden.py": "print(1)" },
				testCommand: [process.execPath, "-e", "process.exit(0)"],
			}),
			/outside editablePaths/,
		);

		const symlinkPath = path.join(ws, "linked.py");
		fs.symlinkSync(outsideFile, symlinkPath);
		await assert.rejects(
			runner.runLab({
				labId: "lab-symlink-1",
				depHash: "v1",
				language: "python",
				workspaceDir: ws,
				editablePaths: ["linked.py"],
				files: { "linked.py": "overwrite" },
				testCommand: [process.execPath, "-e", "process.exit(0)"],
			}),
			/Symlink escape/,
		);
		assert.equal(fs.readFileSync(outsideFile, "utf8"), "secret");
	});

	it("strips host secrets from env and isolates HOME/TMPDIR", async () => {
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, allowBwrap: false });
		const ws = makeWorkspace("env-sanitize");
		const result = await runner.runLab({
			labId: "lab-env-1",
			depHash: "v1",
			language: "typescript",
			workspaceDir: ws,
			editablePaths: ["check.mjs"],
			seed: 42,
			files: {
				"check.mjs": [
					"const out = {",
					"  hasOpenAI: 'OPENAI_API_KEY' in process.env,",
					"  hasAws: 'AWS_SECRET_ACCESS_KEY' in process.env,",
					"  seed: process.env.DTUDY_SEED,",
					"  hasCargoTarget: Boolean(process.env.CARGO_TARGET_DIR),",
					"  hasCcache: Boolean(process.env.CCACHE_DIR),",
					"  hasGoCache: Boolean(process.env.GOCACHE),",
					"  home: process.env.HOME,",
					"};",
					"console.log(JSON.stringify(out));",
				].join("\n"),
			},
			testCommand: [process.execPath, "check.mjs"],
		});

		assert.equal(result.ok, true);
		const parsed = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
		assert.equal(parsed.hasOpenAI, false);
		assert.equal(parsed.hasAws, false);
		assert.equal(parsed.seed, "42");
		assert.equal(parsed.hasCargoTarget, true);
		assert.equal(parsed.hasCcache, true);
		assert.equal(parsed.hasGoCache, true);
		assert.notEqual(parsed.home, process.env.HOME);
	});
});

describe("LabRunner two-phase execution, reports, timeouts, RSS kill, and lock cleanup", () => {
	it("runs compile then test, injects cache env, and reads StructuredTestReport", async () => {
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, allowBwrap: false });
		const ws = makeWorkspace("two-phase");
		const res = await runner.runLab({
			labId: "lab-two-phase",
			depHash: "hash1",
			language: "typescript",
			workspaceDir: ws,
			editablePaths: ["compile.mjs", "test.mjs"],
			seed: 1337,
			files: {
				"compile.mjs": [
					"import fs from 'node:fs';",
					"import path from 'node:path';",
					"if (!process.env.CARGO_TARGET_DIR || !process.env.CCACHE_DIR || !process.env.GOCACHE) process.exit(2);",
					"fs.writeFileSync(path.join(process.env.CARGO_TARGET_DIR, 'compiled.flag'), 'ok');",
				].join("\n"),
				"test.mjs": [
					"import fs from 'node:fs';",
					"import path from 'node:path';",
					"const compiled = fs.existsSync(path.join(process.env.CARGO_TARGET_DIR, 'compiled.flag'));",
					"const report = {",
					"  schemaVersion: 1,",
					"  passed: compiled,",
					"  total: 1,",
					"  passedCount: compiled ? 1 : 0,",
					"  failedCount: compiled ? 0 : 1,",
					"  seed: Number(process.env.DTUDY_SEED),",
					"  cases: [{ name: 'compiled_artifact', passed: compiled }],",
					"};",
					"fs.writeFileSync(process.env.DTUDY_REPORT_PATH, JSON.stringify(report));",
				].join("\n"),
			},
			compileCommand: [process.execPath, "compile.mjs"],
			testCommand: [process.execPath, "test.mjs"],
		});

		assert.equal(res.phase, "test");
		assert.equal(res.ok, true);
		assert.equal(res.exitCode, 0);
		assert.equal(res.report?.passed, true);
		assert.equal(res.report?.seed, 1337);
		assert.equal(res.report?.cases[0]?.name, "compiled_artifact");
	});

	it("aborts before test phase if compile fails", async () => {
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, allowBwrap: false });
		const ws = makeWorkspace("compile-fail");
		const marker = path.join(ws, "test-ran.txt");
		const res = await runner.runLab({
			labId: "lab-compile-fail",
			depHash: "v1",
			language: "c",
			workspaceDir: ws,
			editablePaths: ["bad.mjs", "test.mjs"],
			files: {
				"bad.mjs": "console.error('syntax error'); process.exit(1);",
				"test.mjs": `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`,
			},
			compileCommand: [process.execPath, "bad.mjs"],
			testCommand: [process.execPath, "test.mjs"],
		});

		assert.equal(res.phase, "compile");
		assert.equal(res.ok, false);
		assert.equal(res.exitCode, 1);
		assert.match(res.stderr, /syntax error/);
		assert.equal(fs.existsSync(marker), false);
	});

	it("terminates timed-out processes and caps stdout at 64 KiB cleanly", async () => {
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, allowBwrap: false });
		const ws = makeWorkspace("timeout-and-cap");

		const timedOut = await runner.runLab({
			labId: "lab-timeout",
			depHash: "v1",
			language: "other",
			workspaceDir: ws,
			editablePaths: [],
			testTimeoutMs: 120,
			testCommand: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
		});
		assert.equal(timedOut.ok, false);
		assert.equal(timedOut.timedOut, true);

		const capped = await runner.runLab({
			labId: "lab-cap",
			depHash: "v1",
			language: "other",
			workspaceDir: ws,
			editablePaths: [],
			testCommand: [process.execPath, "-e", "process.stdout.write('中'.repeat(30000))"],
		});
		assert.equal(capped.ok, true);
		assert.ok(Buffer.byteLength(capped.stdout, "utf8") <= 64 * 1024);
		assert.equal(capped.stdout.includes("\uFFFD"), false);
	});

	it("kills process tree exceeding maxRssBytes via RSS polling", async () => {
		const runner = createLabRunner({
			cacheRootDir: config.LAB_CACHE_DIR,
			rssPollIntervalMs: 30,
			allowBwrap: false,
		});
		const ws = makeWorkspace("oom-rss");
		const res = await runner.runLab({
			labId: "lab-oom",
			depHash: "v1",
			language: "other",
			workspaceDir: ws,
			editablePaths: [],
			maxRssBytes: 12 * 1024 * 1024,
			testTimeoutMs: 5_000,
			testCommand: [
				process.execPath,
				"-e",
				"const bufs = []; setInterval(() => { const b = Buffer.alloc(4 * 1024 * 1024, 1); bufs.push(b); }, 25);",
			],
		});

		assert.equal(res.ok, false);
		assert.equal(res.oomKilled, true);
		assert.ok((res.peakRssBytes ?? 0) > 12 * 1024 * 1024);
	});

	it("cleans stale cache locks and leftover .cargo-lock files before running", async () => {
		const runner = createLabRunner({
			cacheRootDir: config.LAB_CACHE_DIR,
			staleLockMs: 50,
			allowBwrap: false,
		});
		const ws = makeWorkspace("stale-lock");
		const cacheDir = path.join(config.LAB_CACHE_DIR, "lab-lock-v1");
		fs.mkdirSync(path.join(cacheDir, "cargo-target"), { recursive: true });
		fs.writeFileSync(
			path.join(cacheDir, ".dtudy-lab.lock"),
			JSON.stringify({ pid: 99999999, createdAt: Date.now() - 10_000 }),
		);
		fs.writeFileSync(path.join(cacheDir, "cargo-target", ".cargo-lock"), "stale");

		const res = await runner.runLab({
			labId: "lab-lock",
			depHash: "v1",
			language: "rust",
			workspaceDir: ws,
			editablePaths: [],
			testCommand: [process.execPath, "-e", "process.exit(0)"],
		});

		assert.equal(res.ok, true);
		assert.equal(fs.existsSync(path.join(cacheDir, ".dtudy-lab.lock")), false);
		assert.equal(fs.existsSync(path.join(cacheDir, "cargo-target", ".cargo-lock")), false);
	});
});

describe("5-second scientific computing & ML probe scaffold helpers", () => {
	it("generates and executes all 5 pure-CPU Python probes with StructuredTestReport", async () => {
		assert.match(generateScientificProbeSnippet("coprime_dimensions"), /probe_coprime_dimensions/);
		assert.match(generateScientificProbeSnippet("extreme_value_leak"), /probe_extreme_value_leak/);
		assert.match(generateScientificProbeSnippet("gradcheck_float64"), /probe_gradcheck_float64/);
		assert.match(generateScientificProbeSnippet("grid_convergence_order"), /probe_grid_convergence_order/);
		assert.match(generateScientificProbeSnippet("ill_conditioned_scale"), /probe_ill_conditioned_scale/);

		const script = buildPythonProbeHarness({
			probes: [
				"coprime_dimensions",
				"extreme_value_leak",
				"gradcheck_float64",
				"grid_convergence_order",
				"ill_conditioned_scale",
			],
			setupCode: [
				"def shape_fn(b, h, w): return (b, h, w)",
				"def predict_fn(vals, mask, fill=0.0): return sum(fill if m else v for v, m in zip(vals, mask))",
				"def val_and_grad(x): return sum(v * v for v in x), [2.0 * v for v in x]",
				"def grid_err(n): return 1.0 / (n * n)",
				"def solve_err(scale): return 1e-12 * math.log10(scale + 10.0)",
			].join("\n"),
			extraChecks: [
				{ name: "coprime", body: "probe_coprime_dimensions(shape_fn)" },
				{ name: "leak", body: "probe_extreme_value_leak(predict_fn)" },
				{ name: "gradcheck", body: "probe_gradcheck_float64(val_and_grad)" },
				{ name: "convergence", body: "probe_grid_convergence_order(grid_err)" },
				{ name: "conditioning", body: "probe_ill_conditioned_scale(solve_err)" },
			],
		});

		const ws = makeWorkspace("python-probes");
		const res = await stores.labRunner.runLab({
			labId: "lab-py-probes",
			depHash: "v1",
			language: "python",
			workspaceDir: ws,
			editablePaths: ["probe_test.py"],
			files: { "probe_test.py": script },
			seed: 7,
			testCommand: ["python3", "probe_test.py"],
		});

		assert.equal(res.ok, true);
		assert.equal(res.report?.passed, true);
		assert.equal(res.report?.total, 5);
		assert.equal(res.report?.passedCount, 5);
		assert.equal(res.report?.seed, 7);
	});
});
