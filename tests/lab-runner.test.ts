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
	LabSandboxUnavailableError,
	buildBwrapArgs,
	buildPythonProbeHarness,
	createLabRunner,
	generateScientificProbeSnippet,
	normalizeLabRelativePath,
} = await import("../src/store/lab-runner.ts");
const { dtudyPracticeTools, runLabProbeTool } = await import("../src/agent/tools/dtudy-practice.ts");
const { compileMicroDrillsBatch } = await import("../src/agent/drill-compiler/index.ts");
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
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, sandboxMode: "none" });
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
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, sandboxMode: "none" });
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
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, sandboxMode: "none" });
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
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, sandboxMode: "none" });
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
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, sandboxMode: "none" });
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
			sandboxMode: "none",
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
			sandboxMode: "none",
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
		const runner = createLabRunner({ cacheRootDir: config.LAB_CACHE_DIR, sandboxMode: "none" });
		const res = await runner.runLab({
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

function collectFlagPairs(args: string[], flag: string): Array<[string, string]> {
	const pairs: Array<[string, string]> = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--") break;
		if (args[i] === flag && i + 2 < args.length) {
			pairs.push([args[i + 1]!, args[i + 2]!]);
			i += 2;
		}
	}
	return pairs;
}

describe("LabRunner sandbox hardening (bwrap minimal mounts & fail-closed)", () => {
	it("buildBwrapArgs uses minimal mounts, isolation flags, and enforces forbiddenRoots", () => {
		const ws = makeWorkspace("bwrap-args-ws");
		const runDir = path.join(TMP_DATA, "bwrap-run");
		const cacheDir = path.join(TMP_DATA, "bwrap-cache");
		fs.mkdirSync(runDir, { recursive: true });
		fs.mkdirSync(cacheDir, { recursive: true });

		// Safe toolchain outside system prefixes (e.g. versioned nvm-like layout).
		const toolchainRoot = path.join(TMP_DATA, "fake-nvm", "v1.0.0");
		const toolchainBin = path.join(toolchainRoot, "bin");
		fs.mkdirSync(toolchainBin, { recursive: true });
		const fakeTool = path.join(toolchainBin, "custom-node");
		fs.writeFileSync(fakeTool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

		const args = buildBwrapArgs({
			command: ["custom-node", "probe.js"],
			workspaceRealRoot: fs.realpathSync(ws),
			runDir: fs.realpathSync(runDir),
			cacheDir: fs.realpathSync(cacheDir),
			pathEnv: toolchainBin,
		});

		for (const flag of [
			"--unshare-net",
			"--unshare-pid",
			"--unshare-ipc",
			"--unshare-uts",
			"--new-session",
			"--die-with-parent",
		]) {
			assert.ok(args.includes(flag), `missing required isolation flag ${flag}`);
		}

		const roBinds = collectFlagPairs(args, "--ro-bind");
		const rwBinds = collectFlagPairs(args, "--bind");
		const allBindTargets = [...roBinds, ...rwBinds].map(([src]) => src);

		assert.equal(
			roBinds.some(([src, dst]) => src === "/" || dst === "/"),
			false,
			"must never emit --ro-bind / /",
		);
		assert.ok(
			roBinds.some(([src, dst]) => src === fs.realpathSync(toolchainRoot) && dst === fs.realpathSync(toolchainRoot)),
			"should mount narrow parent-of-bin toolchain prefix",
		);

		for (const forbidden of [
			os.homedir(),
			config.ROOT,
			config.PATHS.data,
			path.dirname(config.AUTH_FILE),
		]) {
			const realForbidden = fs.realpathSync(forbidden);
			assert.equal(
				allBindTargets.includes(realForbidden),
				false,
				`must never mount forbidden root ${realForbidden}`,
			);
		}

		assert.deepEqual(rwBinds, [
			[fs.realpathSync(ws), fs.realpathSync(ws)],
			[fs.realpathSync(runDir), fs.realpathSync(runDir)],
			[fs.realpathSync(cacheDir), fs.realpathSync(cacheDir)],
		]);
		assert.equal(args[args.indexOf("--tmpfs") + 1], "/tmp");
		assert.ok(args.indexOf("--tmpfs") < args.indexOf("--bind"));
		assert.deepEqual(args.slice(args.indexOf("--")), ["--", "custom-node", "probe.js"]);

		// Binary directly under <forbidden>/bin/tool would resolve prefix to <forbidden> -> refused.
		const forbiddenRoot = path.join(TMP_DATA, "forbidden-home");
		const forbiddenBin = path.join(forbiddenRoot, "bin");
		fs.mkdirSync(forbiddenBin, { recursive: true });
		const unsafeTool = path.join(forbiddenBin, "unsafe-tool");
		fs.writeFileSync(unsafeTool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

		const unsafeArgs = buildBwrapArgs({
			command: [unsafeTool],
			workspaceRealRoot: fs.realpathSync(ws),
			runDir: fs.realpathSync(runDir),
			cacheDir: fs.realpathSync(cacheDir),
			forbiddenRoots: [forbiddenRoot],
		});
		const unsafeRoBinds = collectFlagPairs(unsafeArgs, "--ro-bind").map(([src]) => src);
		assert.equal(
			unsafeRoBinds.includes(fs.realpathSync(forbiddenRoot)),
			false,
			"must refuse to mount toolchain prefix equal to or containing a forbidden root",
		);
	});

	it("fails closed when bwrap is unavailable without explicit env opt-in", async () => {
		const ws = makeWorkspace("fail-closed");
		const runner = createLabRunner({
			cacheRootDir: config.LAB_CACHE_DIR,
			probeBwrap: () => false,
			env: { NODE_ENV: "test" },
		});

		const status = runner.getSandboxStatus?.();
		assert.equal(status?.available, false);
		assert.equal(status?.mode, "unavailable");
		assert.ok(status?.reason);

		const sentinelPath = path.join(ws, "should-not-exist.py");
		await assert.rejects(
			runner.runLab({
				labId: "lab-fail-closed",
				depHash: "v1",
				language: "python",
				workspaceDir: ws,
				editablePaths: ["should-not-exist.py"],
				files: { "should-not-exist.py": "print('nope')" },
				testCommand: [process.execPath, "-e", "process.exit(0)"],
			}),
			LabSandboxUnavailableError,
		);
		assert.equal(fs.existsSync(sentinelPath), false, "must fail before writing workspace files");

		// Explicit opt-in via DTUDY_LAB_ALLOW_UNSANDBOXED=1 permits unsandboxed execution.
		const optInRunner = createLabRunner({
			cacheRootDir: config.LAB_CACHE_DIR,
			probeBwrap: () => false,
			env: { NODE_ENV: "test", DTUDY_LAB_ALLOW_UNSANDBOXED: "1" },
		});
		assert.deepEqual(
			{ available: optInRunner.getSandboxStatus?.().available, mode: optInRunner.getSandboxStatus?.().mode },
			{ available: true, mode: "unsandboxed" },
		);
		const res = await optInRunner.runLab({
			labId: "lab-opt-in",
			depHash: "v1",
			language: "other",
			workspaceDir: ws,
			editablePaths: [],
			testCommand: [process.execPath, "-e", "console.log('ok')"],
		});
		assert.equal(res.ok, true);
		assert.equal(res.stdout.trim(), "ok");

		// Legacy allowBwrap: false still maps cleanly to sandboxMode: "none".
		const legacyRunner = createLabRunner({
			cacheRootDir: config.LAB_CACHE_DIR,
			allowBwrap: false,
		});
		assert.equal(legacyRunner.getSandboxStatus?.().available, true);
		assert.equal(legacyRunner.getSandboxStatus?.().mode, "unsandboxed");
	});

	it("wraps both compileCommand and testCommand with bwrap when sandboxMode is bwrap", async () => {
		const ws = makeWorkspace("bwrap-both-phases");
		const fakeBin = path.join(TMP_DATA, "fake-bwrap-bin");
		const logFile = path.join(TMP_DATA, "bwrap-invocations.jsonl");
		fs.mkdirSync(fakeBin, { recursive: true });
		fs.rmSync(logFile, { force: true });

		const fakeBwrap = path.join(fakeBin, "bwrap");
		const loggerJs = path.join(fakeBin, "logger.cjs");
		fs.writeFileSync(
			loggerJs,
			`const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`,
			"utf8",
		);
		const loggerScript = `#!/bin/sh\nexec "${process.execPath}" "${loggerJs}" "$@"\n`;
		fs.writeFileSync(fakeBwrap, loggerScript, { mode: 0o755 });

		const prevPath = process.env.PATH;
		process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? ""}`;
		try {
			const runner = createLabRunner({
				cacheRootDir: config.LAB_CACHE_DIR,
				sandboxMode: "bwrap",
				probeBwrap: () => true,
			});
			assert.equal(runner.getSandboxStatus?.().mode, "bwrap");

			const res = await runner.runLab({
				labId: "lab-bwrap-both",
				depHash: "v1",
				language: "c",
				workspaceDir: ws,
				editablePaths: [],
				compileCommand: ["cc", "-O2", "probe.c", "-o", "probe_bin"],
				testCommand: ["./probe_bin", "--seed", "7"],
			});
			assert.equal(res.ok, true);
		} finally {
			if (prevPath === undefined) delete process.env.PATH;
			else process.env.PATH = prevPath;
		}

		const calls = fs
			.readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as string[]);
		assert.equal(calls.length, 2, "expected bwrap to wrap both compile and test phases");

		for (const call of calls) {
			assert.ok(call.includes("--unshare-net"));
			assert.ok(call.includes("--unshare-pid"));
			assert.ok(call.includes("--die-with-parent"));
			const roBinds = collectFlagPairs(call, "--ro-bind");
			assert.equal(
				roBinds.some(([src]) => src === "/"),
				false,
				"bwrap invocation must never emit --ro-bind / /",
			);
		}
		assert.deepEqual(calls[0]!.slice(calls[0]!.indexOf("--")), [
			"--",
			"cc",
			"-O2",
			"probe.c",
			"-o",
			"probe_bin",
		]);
		assert.deepEqual(calls[1]!.slice(calls[1]!.indexOf("--")), [
			"--",
			"./probe_bin",
			"--seed",
			"7",
		]);
	});

	it("dtudyPracticeTools hides run_lab_probe and drill-compiler skips verification when sandbox is unavailable", async () => {
		const unavailableRunner = {
			getSandboxStatus: () => ({ available: false, mode: "unavailable" as const, reason: "no bwrap" }),
			runLab: async () => {
				throw new LabSandboxUnavailableError("no bwrap");
			},
		};
		const availableRunner = {
			getSandboxStatus: () => ({ available: true, mode: "bwrap" as const }),
			runLab: async () => {
				throw new Error("should not execute");
			},
		};
		const toolMap = {
			problem: { name: "problem" } as never,
			run_lab_probe: { name: "run_lab_probe" } as never,
		};

		const hidden = dtudyPracticeTools({ labRunner: unavailableRunner }, toolMap);
		assert.equal("run_lab_probe" in hidden, false);
		assert.equal("problem" in hidden, true);

		const kept = dtudyPracticeTools({ labRunner: availableRunner }, toolMap);
		assert.equal("run_lab_probe" in kept, true);

		// runLabProbeTool catches LabSandboxUnavailableError cleanly.
		const probeTool = runLabProbeTool(unavailableRunner);
		const probeRes = await probeTool.execute("call-1", {
			language: "node",
			code: "console.log(1)",
		});
		const probeDetails = probeRes.details as { ok: boolean; stderr: string };
		assert.equal(probeDetails.ok, false);
		assert.match(probeDetails.stderr, /no bwrap/);

		// compileMicroDrillsBatch records unavailable sandbox cleanly instead of crashing.
		const batch = await compileMicroDrillsBatch({
			targets: [
				{
					nodeId: "n_test",
					name: "Test node",
					statement: "1 + 1 = 2",
				},
			],
			existingDrills: [],
			runner: unavailableRunner,
			store: {
				appendDrills: () => 0,
				readDrills: () => [],
				rewriteDrills: () => {},
			},
			generateFn: async () => [
				{
					drill: {
						drillId: "d_prog_1",
						nodeId: "n_test",
						questionType: "Q6",
						prompt: "Verify 1 + 1",
						correctAnswer: "2",
						expectedTimeLimitMs: 10_000,
						verifiedBy: "unit_test",
					},
					verificationSpec: {
						labId: "lab-skip",
						depHash: "v1",
						language: "python",
						workspaceDir: TMP_DATA,
						editablePaths: [],
						testCommand: ["python3", "-c", "pass"],
					},
				},
			],
		});
		assert.equal(batch.attempted, 1);
		assert.equal(batch.accepted.length, 0);
		assert.equal(batch.rejected.length, 1);
		assert.match(batch.rejected[0]!.reason, /verifier_sandbox_unavailable/);
	});
});
