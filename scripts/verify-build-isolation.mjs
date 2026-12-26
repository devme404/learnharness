#!/usr/bin/env node
/**
 * Opt-in production build isolation regression.
 *
 * Copies the checkout into a private runtime, seeds synthetic data/auth/
 * maintenance/summary/socket stand-ins and runs the real `npm run build` plus
 * `node scripts/build-server.mjs` under that outer environment. The copied
 * checkout is used so the working tree and its real data/.next/dist are never
 * read or written. While the build commands run, the stand-ins are polled for
 * inode/content/directory changes, no-migration state and socket connectivity;
 * any extra socket connection also fails the check.
 *
 * After the build the script verifies the production Next config/output has no
 * test distDir or build-only flags baked in, nested build-lock validation and
 * direct-build conflict refusal, and that the standalone server boots in a
 * separate isolated scratch directory. With `--smoke` it also runs the real
 * `node scripts/smoke-server.mjs --electron` in the copied checkout while the
 * synthetic fixtures/listener stay watched, then verifies no child process or
 * inner runtime remains.
 *
 * Run: node scripts/verify-build-isolation.mjs [--smoke]
 * Needs the prepared checkout (node_modules, plugin dependencies) and enough
 * temporary space for the copy (~2.5-4 GiB). No dependencies are installed and
 * nothing is published.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createIsolatedRuntime } from "./lib/isolated-runtime.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const SMOKE_MODE = process.argv.includes("--smoke");
const POLL_MS = 150;
const BUILD_TIMEOUT_MS = 10 * 60_000;
const COMMAND_TIMEOUT_MS = 2 * 60_000;
const SMOKE_TIMEOUT_MS = 5 * 60_000;
const SERVER_BOOT_TIMEOUT_MS = 30_000;
const SOCKET_GREETING = "synthetic-listener\n";
const SUMMARY_TITLE = "Synthetic Sentinel Course";
const DATA_SENTINEL = "synthetic-data-stand-in";
const AUTH_SENTINEL = "synthetic-auth-stand-in";
const MAINTENANCE_SENTINEL = "maintenance-v1-stand-in";
const RUNTIME_AUDIT_ENV = "LH_ISOLATED_RUNTIME_AUDIT_ID";
const RUNTIME_AUDIT_MARKER = ".dtudy-runtime-audit.json";

const log = (message) => console.log(`[verify-build-isolation] ${message}`);
const fail = (message) => { throw new Error(message); };
const tail = (text, max = 32_000) => text.length > max ? text.slice(-max) : text;

function shellCommand(name) {
	return process.platform === "win32" ? `${name}.cmd` : name;
}

function copyCheckout(source, destination) {
	const excludedRoot = new Set([
		".git", ".next", "dist", "data", "core-plugins",
		"tsconfig.tsbuildinfo", ".ui-snapshots",
		"auth.json", "chatgpt-credentials.json",
		"github-copilot-credentials.json", "xai-credentials.json",
	]);
	fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
	fs.cpSync(source, destination, {
		recursive: true,
		verbatimSymlinks: true,
		filter(src) {
			const relative = path.relative(source, src);
			if (!relative) return true;
			const parts = relative.split(path.sep);
			if (parts.length === 1) {
				if (excludedRoot.has(parts[0])) return false;
				if (parts[0].startsWith(".env.") || parts[0] === ".env") return false;
				if (/^(chatgpt|github-copilot|xai)-credentials\.json/.test(parts[0])) return false;
			}
			if (parts.length === 2 && parts[0] === "node_modules" && parts[1] === ".cache") return false;
			return true;
		},
	});
}

function setupFixtures(runtime) {
	const dataDir = runtime.env.LH_DATA_DIR;
	const dataHome = runtime.env.XDG_DATA_HOME;
	const runtimeDir = runtime.env.XDG_RUNTIME_DIR;
	const summaryDir = path.join(dataHome, "dtudy");
	const socketDir = path.join(runtimeDir, "dtudy");
	const summaryPath = path.join(summaryDir, "learning-summary.json");
	const socketPath = path.join(socketDir, "learning.sock");
	fs.mkdirSync(summaryDir, { recursive: true, mode: 0o700 });
	fs.chmodSync(summaryDir, 0o700);
	fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
	fs.chmodSync(socketDir, 0o700);

	const now = new Date();
	const date = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
	}).format(now);
	const maintenance = `${JSON.stringify({
		sentinel: MAINTENANCE_SENTINEL,
		version: 1,
		config: {
			nightWindowEnabled: true,
			startHour: 1,
			endHour: 5,
			unknownLegacyConfig: "preserve-me",
		},
		lastRuns: {
			consolidation_batch: {
				at: "2027-01-01T00:00:00.000Z",
				ok: true,
				summary: { sccCliqueCount: 1 },
			},
		},
		unknownRootField: "preserve-me",
	}, null, "\t")}\n`;
	const summary = `${JSON.stringify({
		version: 1,
		generatedAt: now.toISOString(),
		date,
		budgetMinutes: 60,
		courses: [{
			id: "synthetic_course",
			title: SUMMARY_TITLE,
			lifecycle: "active",
			completed: 0,
			total: 1,
		}],
		today: [],
	}, null, "\t")}\n`;
	const files = [
		{ path: path.join(dataDir, "maintenance-state.json"), content: maintenance, mode: 0o600 },
		{ path: path.join(dataDir, "sentinel.txt"), content: `${DATA_SENTINEL}\n`, mode: 0o600 },
		{ path: runtime.env.LH_AUTH_FILE, content: `${JSON.stringify({ sentinel: AUTH_SENTINEL })}\n`, mode: 0o600 },
		{ path: summaryPath, content: summary, mode: 0o644 },
	];
	for (const fixture of files) {
		fs.mkdirSync(path.dirname(fixture.path), { recursive: true, mode: 0o700 });
		fs.writeFileSync(fixture.path, fixture.content, { mode: fixture.mode });
		fs.chmodSync(fixture.path, fixture.mode);
	}
	return {
		paths: {
			socketPath,
			summaryPath,
			maintenancePath: path.join(dataDir, "maintenance-state.json"),
		},
		files: files.map((fixture) => fixture.path),
		directories: [
			{ directory: dataDir, expected: ["maintenance-state.json", "sentinel.txt"] },
			{ directory: summaryDir, expected: ["learning-summary.json"] },
			{ directory: socketDir, expected: ["learning.sock"] },
		],
	};
}

function startSocketListener(socketPath) {
	const state = { connections: 0, expected: 0, server: null };
	const server = net.createServer((socket) => {
		state.connections++;
		socket.end(SOCKET_GREETING);
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		try {
			fs.rmSync(socketPath, { force: true });
		} catch {
			// The fresh runtime should not have one; the listen below still fails closed.
		}
		server.listen(socketPath, () => {
			server.off("error", reject);
			try {
				fs.chmodSync(socketPath, 0o600);
			} catch (error) {
				server.close();
				reject(error);
				return;
			}
			state.server = server;
			resolve(state);
		});
	});
}

async function closeSocketListener(state) {
	const server = state?.server;
	if (!server) return;
	await new Promise((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections?.();
	});
	state.server = null;
}

function fileSnapshot(filename) {
	const bytes = fs.readFileSync(filename);
	const stat = fs.statSync(filename);
	return {
		ino: stat.ino,
		mode: stat.mode & 0o777,
		size: stat.size,
		mtimeMs: stat.mtimeMs,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
}

function captureFixtures(fixtures) {
	const files = {};
	for (const filename of fixtures.files) {
		files[filename] = fileSnapshot(filename);
	}
	const socketStat = fs.statSync(fixtures.paths.socketPath);
	const directories = {};
	for (const { directory } of fixtures.directories) {
		directories[directory] = fs.readdirSync(directory).sort();
	}
	return {
		files,
		socket: {
			ino: socketStat.ino,
			mode: socketStat.mode & 0o777,
			isSocket: socketStat.isSocket(),
		},
		directories,
	};
}

function safeCapture(fixtures, listener) {
	try {
		return { ok: true, state: captureFixtures(fixtures) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function diffCapture(expected, actual) {
	const issues = [];
	for (const [filename, want] of Object.entries(expected.files)) {
		const got = actual.files[filename];
		if (!got) {
			issues.push(`${path.basename(filename)} missing`);
			continue;
		}
		for (const field of ["ino", "mode", "size", "mtimeMs", "sha256"]) {
			if (want[field] !== got[field]) {
				issues.push(`${path.basename(filename)} ${field} changed`);
			}
		}
	}
	for (const field of ["ino", "mode", "isSocket"]) {
		if (expected.socket[field] !== actual.socket[field]) {
			issues.push(`learning.sock ${field} changed`);
		}
	}
	for (const [directory, names] of Object.entries(expected.directories)) {
		const got = actual.directories[directory];
		const label = path.basename(path.dirname(directory)) + "/" + path.basename(directory);
		if (!got) {
			issues.push(`${label} directory missing`);
			continue;
		}
		if (got.length !== names.length || got.some((name, index) => name !== names[index])) {
			const extra = got.filter((name) => !names.includes(name));
			const missing = names.filter((name) => !got.includes(name));
			issues.push(`${label} entries changed${extra.length ? ` (unexpected: ${extra.join(", ")})` : ""}${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
		}
	}
	return issues;
}

function probeSocket(socketPath, timeoutMs = 1500) {
	return new Promise((resolve) => {
		const socket = net.connect(socketPath);
		let data = "";
		let settled = false;
		const done = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const timer = setTimeout(() => done({ ok: false, error: "timeout" }), timeoutMs);
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => { data += chunk; });
		socket.on("end", () => done(data === SOCKET_GREETING
			? { ok: true }
			: { ok: false, error: `unexpected greeting (${data.length} bytes)` }));
		socket.on("error", (error) => done({ ok: false, error: error.code ?? error.message }));
	});
}

function createFixtureMonitor(fixtures, listener, baseline) {
	let stopped = false;
	let loopPromise = null;
	let failure = null;
	let wake = null;
	let probes = 0;

	const checkOnce = async () => {
		const capture = safeCapture(fixtures, listener);
		if (!capture.ok) return [`fixture snapshot failed: ${capture.error}`];
		const issues = diffCapture(baseline, capture.state);
		if (issues.length > 0) return issues;
		if (listener.connections !== listener.expected) {
			return [`unexpected socket connection(s): ${listener.connections} total, ${listener.expected} expected`];
		}
		probes++;
		listener.expected++;
		const probe = await probeSocket(fixtures.paths.socketPath);
		if (!probe.ok) return [`synthetic learning socket unavailable: ${probe.error}`];
		if (listener.connections !== listener.expected) {
			return [`unexpected socket connection during probe: ${listener.connections} total, ${listener.expected} expected`];
		}
		return [];
	};

	const loop = async () => {
		while (!stopped) {
			const issues = await checkOnce();
			if (issues.length > 0) {
				failure = issues;
				return;
			}
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, POLL_MS);
				wake = () => { clearTimeout(timer); resolve(); };
			});
			wake = null;
		}
	};

	return {
		get probes() { return probes; },
		start(onFailure) {
			loopPromise = loop().then(() => {
				if (failure && onFailure) onFailure(failure);
			});
		},
		async stop() {
			stopped = true;
			wake?.();
			if (loopPromise) await loopPromise;
			const issues = await checkOnce();
			if (failure && issues.length === 0) return failure;
			if (failure) return [...failure, ...issues];
			return issues;
		},
	};
}

function killProcessGroup(pid, signal) {
	try {
		process.kill(-pid, signal);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

function processGroupAlive(pid) {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

async function waitForProcessGroupGone(pid, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!processGroupAlive(pid)) return true;
		await delay(50);
	}
	return !processGroupAlive(pid);
}

async function runMonitored(command, args, options) {
	const { cwd, env, timeoutMs, label, fixtures, listener, baseline, stream = true, processGroup = false } = options;
	const useProcessGroup = processGroup && process.platform !== "win32";
	const monitor = createFixtureMonitor(fixtures, listener, baseline);
	let child;
	let stdoutTail = "";
	let stderrTail = "";
	let sawPageCollection = false;
	let timedOut = false;
	let killTimer;
	const childExited = () => !child || child.exitCode !== null || child.signalCode !== null;
	const terminate = (signal) => {
		if (!child || childExited()) return;
		if (useProcessGroup && child.pid && killProcessGroup(child.pid, signal)) return;
		try {
			child.kill(signal);
		} catch {
			/* already gone */
		}
	};
	monitor.start((issues) => {
		if (child && !childExited()) {
			terminate("SIGTERM");
			killTimer ??= setTimeout(() => {
				if (!childExited()) terminate("SIGKILL");
			}, 5000);
		}
		log(`${label}: fixture violation detected (${issues.join("; ")})`);
	});
	// Give the monitor its first turn before the process starts touching files.
	await delay(0);
	try {
		const result = await new Promise((resolve, reject) => {
			try {
				child = spawn(command, args, {
					cwd,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
					detached: useProcessGroup,
				});
			} catch (error) {
				reject(error);
				return;
			}
			const timer = setTimeout(() => {
				timedOut = true;
				terminate("SIGTERM");
				killTimer = setTimeout(() => {
					if (!childExited()) terminate("SIGKILL");
				}, 5000);
			}, timeoutMs);
			child.stdout.on("data", (chunk) => {
				const text = chunk.toString("utf8");
				if (stream) process.stdout.write(text);
				stdoutTail = tail(stdoutTail + text);
				if (/Collecting page data|Generating static pages/.test(text)) sawPageCollection = true;
			});
			child.stderr.on("data", (chunk) => {
				const text = chunk.toString("utf8");
				if (stream) process.stderr.write(text);
				stderrTail = tail(stderrTail + text);
			});
			child.on("error", (error) => {
				clearTimeout(timer);
				clearTimeout(killTimer);
				reject(error);
			});
			child.on("close", (code, signal) => {
				clearTimeout(timer);
				clearTimeout(killTimer);
				resolve({ code, signal });
			});
		});
		const monitorIssues = await monitor.stop();
		if (monitorIssues.length > 0) {
			fail(`${label}: synthetic fixtures changed or socket was contacted during the command: ${monitorIssues.join("; ")}`);
		}
		if (timedOut) fail(`${label}: timed out after ${timeoutMs}ms`);
		if (useProcessGroup && child?.pid) {
			const gone = await waitForProcessGroupGone(child.pid);
			if (!gone) {
				killProcessGroup(child.pid, "SIGKILL");
				fail(`${label}: child processes remained alive after exit`);
			}
		}
		return { ...result, stdoutTail, stderrTail, sawPageCollection };
	} finally {
		if (!childExited()) terminate("SIGKILL");
		if (useProcessGroup && child?.pid && processGroupAlive(child.pid)) {
			killProcessGroup(child.pid, "SIGKILL");
		}
		clearTimeout(killTimer);
	}
}

function innerRuntimeScratchBases(runtime) {
	return [...new Set([path.dirname(runtime.root), runtime.env.TMPDIR])];
}

function hasRuntimeAuditMarker(filename, auditId) {
	if (!auditId) return false;
	try {
		const marker = JSON.parse(fs.readFileSync(path.join(filename, RUNTIME_AUDIT_MARKER), "utf8"));
		return marker?.auditId === auditId;
	} catch {
		return false;
	}
}

function listInnerRuntimeEntries(runtime) {
	const entries = [];
	const auditId = process.env[RUNTIME_AUDIT_ENV];
	const outerTmp = path.resolve(runtime.env.TMPDIR);
	for (const base of innerRuntimeScratchBases(runtime)) {
		let names;
		try {
			names = fs.readdirSync(base);
		} catch {
			continue;
		}
		for (const name of names) {
			const filename = path.join(base, name);
			if (filename === runtime.root) continue;
			if (name.startsWith("lh-authoring-")) {
				// build-server creates this directly in this run's private TMPDIR;
				// other scratch bases are shared with unrelated concurrent runners.
				if (path.resolve(base) === outerTmp) entries.push(filename);
				continue;
			}
			if (!name.startsWith("dtudy-")) continue;
			// Shared /tmp is also used by concurrently running tests. Only count
			// runtime roots carrying this run's private audit marker.
			if (hasRuntimeAuditMarker(filename, auditId)) entries.push(filename);
		}
	}
	return entries.sort();
}

function captureInnerRuntimeEntries(runtime) {
	return new Set(listInnerRuntimeEntries(runtime));
}

function assertNoInnerTemps(runtime, label, baseline) {
	const leaked = listInnerRuntimeEntries(runtime).filter((entry) => !baseline.has(entry));
	if (leaked.length > 0) fail(`${label}: private build runtime was not cleaned up (${leaked.join(", ")})`);
}

function readProductionConfig(filename) {
	assert.equal(fs.existsSync(filename), true, `missing production config ${path.relative(ROOT, filename)}`);
	const parsed = JSON.parse(fs.readFileSync(filename, "utf8"));
	const config = parsed?.config ?? parsed;
	assert.equal(typeof config, "object", `${filename} has no config object`);
	return config;
}

function allFilesUnder(directory, excludedTopLevel = new Set()) {
	const files = [];
	const visit = (current) => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const filename = path.join(current, entry.name);
			if (current === directory && excludedTopLevel.has(entry.name)) continue;
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) visit(filename);
			else if (entry.isFile()) files.push(filename);
		}
	};
	visit(directory);
	return files;
}

function assertProductionOutputClean(copyRoot, runtime, fixtures) {
	const standalone = path.join(copyRoot, ".next", "standalone");
	assert.equal(fs.existsSync(standalone), true, "standalone output missing");
	for (const relative of ["data", "auth.json", "chatgpt-credentials.json", "github-copilot-credentials.json", "xai-credentials.json"]) {
		assert.equal(fs.existsSync(path.join(standalone, relative)), false, `standalone contains forbidden ${relative}`);
	}

	const forbiddenConfigTokens = [
		"LH_TEST_DIST_DIR",
		"LH_BUILD_ISOLATED",
		"LH_BUILD_LOCK_TOKEN",
		"LH_ISOLATED_RUNTIME",
		"dtudy-test-",
		".test-dist",
		...fixtures.files,
		fixtures.paths.socketPath,
		runtime.env.HOME,
		runtime.env.XDG_DATA_HOME,
		runtime.env.XDG_CONFIG_HOME,
		runtime.env.XDG_CACHE_HOME,
		runtime.env.XDG_RUNTIME_DIR,
		runtime.env.LH_DATA_DIR,
		runtime.env.LH_AUTH_FILE,
	];
	for (const filename of [
		path.join(copyRoot, ".next", "required-server-files.json"),
		path.join(standalone, ".next", "required-server-files.json"),
	]) {
		const config = readProductionConfig(filename);
		assert.equal(config.distDir, ".next", `${filename} distDir is not production .next`);
		assert.equal(config.output, "standalone", `${filename} output is not standalone`);
		assert.equal(config.typescript?.ignoreBuildErrors === true, false, `${filename} disabled TypeScript checks`);
		assert.deepEqual(Object.keys(config.env ?? {}).sort(), ["LH_HOMEPAGE", "LH_VERSION"]);
		const serialized = JSON.stringify(config);
		for (const token of forbiddenConfigTokens) {
			assert.equal(serialized.includes(token), false, `${filename} contains forbidden production config token ${token}`);
		}
	}
	const serverJs = fs.readFileSync(path.join(standalone, "server.js"), "utf8");
	for (const token of ["LH_TEST_DIST_DIR", "LH_BUILD_ISOLATED", "LH_BUILD_LOCK_TOKEN", ...fixtures.files, fixtures.paths.socketPath, runtime.env.HOME, runtime.env.XDG_DATA_HOME, runtime.env.LH_DATA_DIR, runtime.env.LH_AUTH_FILE]) {
		assert.equal(serverJs.includes(token), false, `standalone/server.js contains temporary value ${token}`);
	}

	const forbiddenPayload = [
		DATA_SENTINEL,
		AUTH_SENTINEL,
		MAINTENANCE_SENTINEL,
		SUMMARY_TITLE,
		...fixtures.files,
		fixtures.paths.socketPath,
		runtime.env.HOME,
		runtime.env.XDG_DATA_HOME,
		runtime.env.XDG_CONFIG_HOME,
		runtime.env.XDG_CACHE_HOME,
		runtime.env.XDG_RUNTIME_DIR,
		runtime.env.LH_DATA_DIR,
		runtime.env.LH_AUTH_FILE,
	].map((value) => Buffer.from(value));
	for (const filename of allFilesUnder(standalone, new Set(["node_modules"]))) {
		const bytes = fs.readFileSync(filename);
		for (const token of forbiddenPayload) {
			assert.equal(bytes.includes(token), false, `standalone payload contains synthetic fixture/path: ${path.relative(standalone, filename)}`);
		}
	}
	const nextEntries = fs.readdirSync(path.join(copyRoot, ".next"));
	assert.equal(nextEntries.some((name) => name.startsWith("dtudy-test-")), false, ".next contains a private test distDir");
	assert.equal(fs.existsSync(path.join(copyRoot, ".next", "cache", "dtudy-build.lock")), false, "build lock not released");
}

function makeConflictEnv(runtime) {
	return {
		...runtime.env,
		NODE_ENV: "production",
		NEXT_TELEMETRY_DISABLED: "1",
	};
}

async function checkDirectBuildConflicts({ copyRoot, runtime, fixtures, listener, baseline }) {
	const nextBin = path.join(copyRoot, "node_modules", "next", "dist", "bin", "next");
	const env = makeConflictEnv(runtime);
	const buildIdPath = path.join(copyRoot, ".next", "BUILD_ID");
	const standaloneServer = path.join(copyRoot, ".next", "standalone", "server.js");
	const beforeBuildId = fileSnapshot(buildIdPath);
	const beforeServer = fileSnapshot(standaloneServer);
	const assertOutputsUntouched = () => {
		assert.deepEqual(fileSnapshot(buildIdPath), beforeBuildId, "conflicting direct build replaced BUILD_ID");
		assert.deepEqual(fileSnapshot(standaloneServer), beforeServer, "conflicting direct build replaced standalone server");
	};

	// Direct `next build` must refuse while a checkout dev lock is live.
	const devLock = path.join(copyRoot, ".next", "dev", "lock");
	fs.mkdirSync(path.dirname(devLock), { recursive: true });
	fs.writeFileSync(devLock, `${JSON.stringify({ pid: process.pid, port: 3000, hostname: "localhost" })}\n`);
	try {
		const result = await runMonitored(process.execPath, [nextBin, "build"], {
			cwd: copyRoot, env, timeoutMs: COMMAND_TIMEOUT_MS, label: "direct next build during dev lock",
			fixtures, listener, baseline, stream: false,
		});
		assert.notEqual(result.code, 0, "direct next build was not denied during active checkout dev");
		assert.match(`${result.stdoutTail}${result.stderrTail}`, /checkout dev\/test runtime is active/);
		assertOutputsUntouched();
	} finally {
		fs.rmSync(path.join(copyRoot, ".next", "dev"), { recursive: true, force: true });
	}

	// Direct `next build` must refuse while another build holds the lock.
	const buildLock = path.join(copyRoot, ".next", "cache", "dtudy-build.lock");
	const token = "synthetic-nested-lock-token";
	fs.mkdirSync(path.dirname(buildLock), { recursive: true });
	fs.writeFileSync(buildLock, `${JSON.stringify({ version: 1, pid: process.pid, kind: "verify-holder", token })}\n`, { mode: 0o600 });
	try {
		const result = await runMonitored(process.execPath, [nextBin, "build"], {
			cwd: copyRoot, env, timeoutMs: COMMAND_TIMEOUT_MS, label: "direct next build during build lock",
			fixtures, listener, baseline, stream: false,
		});
		assert.notEqual(result.code, 0, "direct next build was not denied during active build lock");
		assert.match(`${result.stdoutTail}${result.stderrTail}`, /another build holds/);
		assertOutputsUntouched();

		// A nested child inherits the lock only with the matching token; its
		// release must not remove the parent lock.
		const helperUrl = pathToFileURL(path.join(copyRoot, "scripts", "lib", "build-coordination.mjs")).href;
		const nestedScript = `import { acquireBuildLock } from ${JSON.stringify(helperUrl)};\n` +
			`const lock = acquireBuildLock(${JSON.stringify(copyRoot)}, { kind: "nested verify" });\n` +
			"process.stdout.write(JSON.stringify({ inherited: lock.inherited }));\n" +
			"lock.release();\n";
		const nested = spawnSync(process.execPath, ["--input-type=module", "-e", nestedScript], {
			cwd: copyRoot, env: { ...env, LH_BUILD_LOCK_TOKEN: token }, encoding: "utf8", timeout: 20_000,
		});
		assert.equal(nested.status, 0, `nested lock child failed: ${nested.stderr}`);
		assert.equal(JSON.parse(nested.stdout.trim()).inherited, true);
		assert.equal(fs.existsSync(buildLock), true, "nested child released the parent's build lock");

		const wrong = spawnSync(process.execPath, ["--input-type=module", "-e", nestedScript], {
			cwd: copyRoot, env: { ...env, LH_BUILD_LOCK_TOKEN: "wrong-synthetic-token" }, encoding: "utf8", timeout: 20_000,
		});
		assert.notEqual(wrong.status, 0, "nested child accepted the wrong build lock token");
		assert.match(wrong.stderr, /inherited build lock/);
	} finally {
		fs.rmSync(buildLock, { force: true });
	}
}

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => {
				if (!address || typeof address === "string") reject(new Error("no loopback port assigned"));
				else resolve(address.port);
			});
		});
	});
}

async function smokeStandalone(sourceStandalone) {
	const runtime = createIsolatedRuntime("dtudy-build-prod-smoke");
	let child;
	try {
		const standalone = path.join(runtime.root, "standalone");
		fs.cpSync(sourceStandalone, standalone, { recursive: true, verbatimSymlinks: true });
		const port = await freePort();
		const env = {
			...runtime.env,
			NODE_ENV: "production",
			PORT: String(port),
			HOSTNAME: "127.0.0.1",
			NEXT_TELEMETRY_DISABLED: "1",
		};
		let logTail = "";
		child = spawn(process.execPath, [path.join(standalone, "server.js")], {
			cwd: standalone, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
		});
		const keep = (chunk) => { logTail = tail(logTail + chunk.toString("utf8"), 12_000); };
		child.stdout.on("data", keep);
		child.stderr.on("data", keep);
		let exited = false;
		child.on("exit", () => { exited = true; });
		const get = (route) => new Promise((resolve) => {
			const request = http.get(`http://127.0.0.1:${port}${route}`, (response) => {
				response.resume();
				response.on("end", () => resolve(response.statusCode ?? 0));
			});
			request.on("error", () => resolve(0));
			request.setTimeout(3000, () => { request.destroy(); resolve(0); });
		});
		const deadline = Date.now() + SERVER_BOOT_TIMEOUT_MS;
		let rootStatus = 0;
		while (Date.now() < deadline) {
			if (exited) fail(`standalone server exited before boot:\n${logTail}`);
			rootStatus = await get("/");
			if (rootStatus === 200) break;
			await delay(250);
		}
		if (rootStatus !== 200) fail(`standalone server never answered GET / (last ${rootStatus}):\n${logTail}`);
		const settingsStatus = await get("/api/settings");
		if (settingsStatus !== 200) fail(`standalone server GET /api/settings -> ${settingsStatus}:\n${logTail}`);
	} finally {
		if (child && child.exitCode === null) {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill("SIGTERM");
			await Promise.race([
				exited,
				delay(3000).then(() => {
					if (child.exitCode === null) child.kill("SIGKILL");
				}),
			]);
			await Promise.race([exited, delay(2000)]);
		}
		runtime.cleanup();
	}
}

async function main() {
	const previousAuditId = process.env[RUNTIME_AUDIT_ENV];
	process.env[RUNTIME_AUDIT_ENV] = randomUUID();
	const runtime = createIsolatedRuntime("dtudy-build-isolation");
	let listener;
	let copyRoot;
	try {
		const fixtures = setupFixtures(runtime);
		listener = await startSocketListener(fixtures.paths.socketPath);
		const baseline = captureFixtures(fixtures);
		const innerRuntimeBaseline = captureInnerRuntimeEntries(runtime);

		copyRoot = path.join(runtime.root, "repo");
		log("copying checkout into private runtime (excluding outputs and real data/secrets)...");
		copyCheckout(ROOT, copyRoot);

		const buildEnv = {
			...runtime.env,
			npm_config_update_notifier: "false",
			npm_config_fund: "false",
			npm_config_audit: "false",
		};

		log("running npm run build in isolated copied checkout...");
		const build = await runMonitored(shellCommand("npm"), ["run", "build"], {
			cwd: copyRoot, env: buildEnv, timeoutMs: BUILD_TIMEOUT_MS, label: "npm run build",
			fixtures, listener, baseline,
		});
		if (build.code !== 0) {
			fail(`npm run build failed (${build.signal ?? build.code}):\n${tail(build.stderrTail + build.stdoutTail, 6000)}`);
		}
		assert.equal(build.sawPageCollection, true, "build did not report page collection/static generation");
		assertNoInnerTemps(runtime, "npm run build", innerRuntimeBaseline);
		log("npm run build passed; fixtures unchanged through page collection");

		log("running node scripts/build-server.mjs...");
		const server = await runMonitored(process.execPath, [path.join(copyRoot, "scripts", "build-server.mjs")], {
			cwd: copyRoot, env: buildEnv, timeoutMs: COMMAND_TIMEOUT_MS, label: "build-server",
			fixtures, listener, baseline,
		});
		if (server.code !== 0) {
			fail(`build-server failed (${server.signal ?? server.code}):\n${tail(server.stderrTail + server.stdoutTail, 6000)}`);
		}
		assertNoInnerTemps(runtime, "build-server", innerRuntimeBaseline);
		log("build-server passed; payload verified and fixtures unchanged");

		const finalCapture = safeCapture(fixtures, listener);
		assert.equal(finalCapture.ok, true, `final fixture snapshot failed: ${finalCapture.error}`);
		assert.deepEqual(diffCapture(baseline, finalCapture.state), []);
		assert.equal(listener.connections, listener.expected, "unexpected socket connection during build");
		assertProductionOutputClean(copyRoot, runtime, fixtures);
		log("production output has no test distDir, build-only flags or fixture paths/sentinels");

		await checkDirectBuildConflicts({ copyRoot, runtime, fixtures, listener, baseline });
		log("nested lock validation and direct-build conflict refusal passed");

		log("booting standalone production server in separate scratch runtime...");
		await smokeStandalone(path.join(copyRoot, ".next", "standalone"));
		assertNoInnerTemps(runtime, "standalone production server", innerRuntimeBaseline);
		log("standalone production server booted and answered GET / and /api/settings");

		const afterSmoke = safeCapture(fixtures, listener);
		assert.equal(afterSmoke.ok, true, `post-smoke fixture snapshot failed: ${afterSmoke.error}`);
		assert.deepEqual(diffCapture(baseline, afterSmoke.state), []);
		assert.equal(listener.connections, listener.expected, "unexpected socket connection during production smoke");

		if (SMOKE_MODE) {
			log("running node scripts/smoke-server.mjs --electron under the live synthetic listener...");
			const smoke = await runMonitored(process.execPath, [path.join(copyRoot, "scripts", "smoke-server.mjs"), "--electron"], {
				cwd: copyRoot,
				env: buildEnv,
				timeoutMs: SMOKE_TIMEOUT_MS,
				label: "smoke-server --electron",
				fixtures,
				listener,
				baseline,
				processGroup: true,
			});
			if (smoke.code !== 0) {
				fail(`smoke-server --electron failed (${smoke.signal ?? smoke.code}):\n${tail(smoke.stderrTail + smoke.stdoutTail, 6000)}`);
			}
			assertNoInnerTemps(runtime, "smoke-server --electron", innerRuntimeBaseline);
			const afterElectronSmoke = safeCapture(fixtures, listener);
			assert.equal(afterElectronSmoke.ok, true, `post-smoke-server fixture snapshot failed: ${afterElectronSmoke.error}`);
			assert.deepEqual(diffCapture(baseline, afterElectronSmoke.state), []);
			assert.equal(listener.connections, listener.expected, "unexpected socket connection during smoke-server --electron");
			const live = await probeSocket(fixtures.paths.socketPath);
			assert.equal(live.ok, true, `synthetic learning socket unavailable after smoke-server: ${live.error}`);
			log("smoke-server --electron passed; fixtures unchanged, synthetic socket live, no child processes or runtime dirs remain");
		}
		console.log("[verify-build-isolation] PASS");
	} finally {
		await closeSocketListener(listener);
		runtime.cleanup();
		if (previousAuditId === undefined) delete process.env[RUNTIME_AUDIT_ENV];
		else process.env[RUNTIME_AUDIT_ENV] = previousAuditId;
	}
}

main().catch((error) => {
	console.error(`[verify-build-isolation] FAIL: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
});
