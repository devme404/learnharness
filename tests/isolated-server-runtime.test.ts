/**
 * Server runtime isolation regressions: inert production builds, private
 * fixture startup, Personal System blocking and explicit synthetic endpoints.
 * Every child runs with `createIsolatedRuntime` env; no real data or services.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { createIsolatedRuntime } from "../scripts/lib/isolated-runtime.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HELPER_URL = new URL("../scripts/lib/isolated-runtime.mjs", import.meta.url).href;

function runChild(env: NodeJS.ProcessEnv, script: string, timeout = 30_000) {
	const result = spawnSync(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", script],
		{ cwd: REPO_ROOT, env, encoding: "utf8", timeout },
	);
	assert.equal(result.status, 0, `child failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
	const lines = result.stdout.trim().split("\n").filter(Boolean);
	return JSON.parse(lines.at(-1)!) as Record<string, any>;
}


function runChildAsync(env: Record<string, string>, script: string, timeout = 30_000): Promise<Record<string, any>> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script],
			{ cwd: REPO_ROOT, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] },
		);
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`child timed out\nstdout: ${stdout}\nstderr: ${stderr}`));
		}, timeout);
		child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
		child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			if (code !== 0) {
				reject(new Error(`child failed (${code})\nstdout: ${stdout}\nstderr: ${stderr}`));
				return;
			}
			const lines = stdout.trim().split("\n").filter(Boolean);
			try { resolve(JSON.parse(lines.at(-1)!) as Record<string, any>); }
			catch (error) { reject(error); }
		});
	});
}

function listen(server: http.Server | import("node:http").Server): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			const address = server.address();
			if (!address || typeof address === "string") reject(new Error("no port"));
			else resolve(address.port);
		});
	});
}

describe("isolated server runtime", () => {
	for (const [label, extraEnv] of [
		["NEXT_PHASE", { NEXT_PHASE: "phase-production-build" }],
		["LH_BUILD_ISOLATED", { LH_BUILD_ISOLATED: "1" }],
	] as const) {
		it(`keeps ${label} production builds inert (no data/auth reads, writes or sockets)`, () => {
			const runtime = createIsolatedRuntime(`rt-bi-${label.toLowerCase()}`);
			try {
				const settings = path.join(runtime.env.LH_DATA_DIR!, "settings.json");
				const summary = path.join(runtime.env.XDG_DATA_HOME!, "dtudy", "learning-summary.json");
				const runtimeFile = path.join(runtime.env.XDG_RUNTIME_DIR!, "dtudy", "learning.sock");
				fs.mkdirSync(path.dirname(summary), { recursive: true });
				fs.mkdirSync(path.dirname(runtimeFile), { recursive: true });
				fs.writeFileSync(settings, '{"version":1,"sentinel":"settings"}');
				fs.writeFileSync(runtime.env.LH_AUTH_FILE!, '{"OPENAI_API_KEY":"synthetic-auth-sentinel"}');
				fs.writeFileSync(summary, '{"sentinel":"summary"}');
				fs.writeFileSync(runtimeFile, "runtime-sentinel");

				const result = runChild(
					{ ...runtime.env, NODE_ENV: "production", ...extraEnv },
					`
						import fs from "node:fs";
						const env = process.env;
						const protectedRoots = [
							env.HOME,
							env.XDG_DATA_HOME,
							env.XDG_CONFIG_HOME,
							env.XDG_CACHE_HOME,
							env.XDG_RUNTIME_DIR,
							env.LH_DATA_DIR,
							env.LH_AUTH_FILE,
						].filter(Boolean);
						const events = [];
						for (const [obj, name] of [
							[fs, "readFileSync"], [fs, "writeFileSync"], [fs, "appendFileSync"],
							[fs, "mkdirSync"], [fs, "rmSync"], [fs, "unlinkSync"], [fs, "renameSync"],
							[fs, "chmodSync"], [fs, "openSync"], [fs, "createWriteStream"],
							[fs, "linkSync"], [fs, "copyFileSync"], [fs, "readdirSync"], [fs, "statSync"],
							[fs, "lstatSync"],
						]) {
							if (typeof obj[name] !== "function") continue;
							const original = obj[name].bind(obj);
							obj[name] = (...args) => {
								const target = typeof args[0] === "string" ? args[0] : "";
								if (target && protectedRoots.some((root) => target === root || target.startsWith(root + "/"))) {
									events.push(name + ":" + target);
								}
								return original(...args);
							};
						}
						const { register } = await import("./instrumentation.ts");
						await register();
						const storesModule = await import("./src/server/stores.ts");
						const startup = await import("./src/server/startup.ts");
						const startupResult = await startup.startHarnessStartup();
						const waited = await startup.waitForHarnessStartup();
						const server = await import("./src/server/index.ts");
						server.startLearningChannel();
						await server.startLearningSummaryExport();
						server.startMaintenanceScheduler();
						const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
						initializeModelCatalog();
						const { initializePlugins } = await import("./src/server/plugins.ts");
						await initializePlugins();
						await Promise.resolve();
						console.log(JSON.stringify({
							events,
							startupResult,
							waited,
							storesLoaded: typeof storesModule.stores === "object",
							channel: server.learningChannelStatus(),
						}));
					`,
				);
				assert.deepEqual(result.events, [], "no protected fixture paths read or written during build");
				assert.equal(result.startupResult.skipped, true);
				assert.equal(result.waited.skipped, true);
				assert.equal(result.channel.status, "disabled");
				assert.equal(fs.readFileSync(settings, "utf8"), '{"version":1,"sentinel":"settings"}');
				assert.equal(fs.readFileSync(runtime.env.LH_AUTH_FILE!, "utf8"), '{"OPENAI_API_KEY":"synthetic-auth-sentinel"}');
				assert.equal(fs.readFileSync(summary, "utf8"), '{"sentinel":"summary"}');
				assert.equal(fs.readFileSync(runtimeFile, "utf8"), "runtime-sentinel");
			} finally {
				runtime.cleanup();
			}
		});
	}

	it("keeps production-like startup, summary publication and channel in private fixtures", () => {
		const runtime = createIsolatedRuntime("rt-ns");
		try {
			const curriculumDir = path.join(runtime.env.LH_DATA_DIR!, "curriculum");
			fs.mkdirSync(curriculumDir, { recursive: true });
			fs.writeFileSync(
				path.join(curriculumDir, "terms.json"),
				JSON.stringify({
					terms: [{ termId: "t1", name: "Synthetic Term", startDate: "2030-01-01", endDate: "2030-06-01", active: true, dailyBudgetMinutes: 60 }],
				}),
			);
			fs.writeFileSync(
				path.join(curriculumDir, "courses.json"),
				JSON.stringify({
					courses: [{
						courseId: "course_synthetic", termId: "t1", title: "Synthetic Course", memoryPoolId: "formal_derivation",
						lifecycle: "active", prerequisiteCourseIds: [], assessmentProfile: { formats: [] }, targetRetentionBand: [0.8, 0.9],
					}],
					chapters: [],
					milestones: [],
					deferredNodeIdsByCourse: {},
				}),
			);
			const result = runChild(
				{ ...runtime.env, NODE_ENV: "production" },
				`
					import fs from "node:fs";
					import path from "node:path";
					let fetchCalls = 0;
					globalThis.fetch = async () => { fetchCalls++; throw new Error("unexpected external fetch"); };
					const { startHarnessStartup, waitForHarnessStartup } = await import("./src/server/startup.ts");
					const { learningChannelStatus, learningChannelPath, stopLearningChannel } = await import("./src/server/learning-channel.ts");
					const { stopLearningSummaryExport } = await import("./src/server/learning-summary.ts");
					const { stopMaintenanceScheduler } = await import("./src/server/maintenance-scheduler.ts");
					const ps = await import("./src/server/personal-system.ts");
					const startup = startHarnessStartup();
					const result = await startup;
					const waited = await waitForHarnessStartup();
					const summaryPath = path.join(process.env.XDG_DATA_HOME, "dtudy", "learning-summary.json");
					const channel = learningChannelStatus();
					const channelPath = learningChannelPath();
					const stat = channelPath ? fs.lstatSync(channelPath, { bigint: true }) : null;
					const source = await ps.readCourseSourceCatalog();
					await stopLearningChannel();
					stopLearningSummaryExport();
					stopMaintenanceScheduler();
					const { stores } = await import("./src/server/stores.ts");
					await stores.derivedIndex.close();
					console.log(JSON.stringify({
						result, waited,
						fetchCalls,
						summaryExists: fs.existsSync(summaryPath),
						summaryPath,
						channel,
						channelPath,
						socketMode: stat ? Number(stat.mode & 0o777n).toString(8) : null,
						socketIsSocket: stat?.isSocket() ?? false,
						channelAfterStop: fs.existsSync(channelPath),
						sourceStatus: source.status,
						sourceReason: source.reason,
					}));
				`,
			);
			assert.equal(result.result.skipped, false);
			assert.equal(result.waited.skipped, false);
			assert.equal(result.fetchCalls, 0, "Personal System default is blocked in isolated runtime");
			assert.equal(result.summaryExists, true);
			assert.ok(String(result.summaryPath).startsWith(runtime.env.XDG_DATA_HOME + path.sep));
			assert.equal(result.channel.status, "listening");
			assert.ok(String(result.channelPath).startsWith(runtime.env.XDG_RUNTIME_DIR + path.sep));
			assert.equal(result.socketIsSocket, true);
			assert.equal(result.socketMode, "600");
			assert.equal(result.channelAfterStop, false);
			assert.equal(result.sourceStatus, "unavailable");
			assert.match(String(result.sourceReason), /isolated runtime/i);
		} finally {
			runtime.cleanup();
		}
	});

	it("installs the isolated external network boundary for directly imported server runtime", () => {
		const runtime = createIsolatedRuntime("rt-net");
		try {
			const result = runChild(runtime.env, `
				await import("./src/server/stores.ts");
				let fetchBlocked = false;
				try { await fetch("https://example.invalid/blocked"); }
				catch (error) { fetchBlocked = /isolated test runtime/i.test(String(error?.cause ?? error)); }
				const http = await import("node:http");
				const { default: dns } = await import("node:dns");
				const dnsBlocked = await new Promise((resolve) => dns.lookup("example.invalid", (error) => resolve(/isolated test runtime/i.test(String(error?.message ?? "")))));
				const httpBlocked = await new Promise((resolve) => {
					const request = http.get("http://203.0.113.1:80/", () => resolve(false));
					request.on("error", (error) => resolve(/isolated test runtime/i.test(String(error?.cause ?? error?.message ?? error)) || error?.code === "ECONNREFUSED"));
				});
				console.log(JSON.stringify({ fetchBlocked, dnsBlocked, httpBlocked }));
			`);
			assert.equal(result.fetchBlocked, true);
			assert.equal(result.dnsBlocked, true);
			assert.equal(result.httpBlocked, true);
		} finally {
			runtime.cleanup();
		}
	});

	it("blocks the default Personal System endpoint in isolated runtime without fetching", () => {
		const runtime = createIsolatedRuntime("rt-ps");
		try {
			const result = runChild(runtime.env, `
				let calls = 0;
				const nativeFetch = globalThis.fetch;
				globalThis.fetch = async (...args) => { calls++; return nativeFetch(...args); };
				const ps = await import("./src/server/personal-system.ts");
				const catalog = await ps.readCourseSourceCatalog();
				const planner = await ps.readPsPlannerInput(Date.parse("2030-03-05T02:00:00Z"));
				console.log(JSON.stringify({ calls, catalog, planner }));
			`);
			assert.equal(result.calls, 0);
			assert.equal(result.catalog.status, "unavailable");
			assert.match(String(result.catalog.reason), /isolated runtime/i);
			assert.equal(result.planner.status, "unavailable");
			assert.match(String(result.planner.reason), /isolated runtime/i);
		} finally {
			runtime.cleanup();
		}
	});

	it("never falls back to /run/user or a real home when isolated XDG paths are missing", () => {
		const runtime = createIsolatedRuntime("rt-missing-xdg");
		try {
			const sentinelHome = path.join(runtime.root, "sentinel-home");
			fs.mkdirSync(sentinelHome, { mode: 0o700 });
			fs.chmodSync(sentinelHome, 0o700);
			const legacySummary = path.join(sentinelHome, ".local", "share", "dtudy", "learning-summary.json");
			fs.mkdirSync(path.dirname(legacySummary), { recursive: true });
			fs.writeFileSync(legacySummary, '{"sentinel":"must-not-read"}');

			const result = runChild(
				{ ...runtime.env, HOME: sentinelHome, USERPROFILE: sentinelHome },
				`
					import fs from "node:fs";
					import path from "node:path";
					const sentinelHome = process.env.HOME;
					const forbiddenRoots = [sentinelHome, "/run/user"];
					const readRaw = fs.readFileSync.bind(fs);
					const events = [];
					const methods = [
						"readFileSync", "writeFileSync", "appendFileSync", "mkdirSync", "rmSync",
						"unlinkSync", "renameSync", "chmodSync", "openSync", "createWriteStream",
						"linkSync", "copyFileSync", "readdirSync", "statSync", "lstatSync", "existsSync",
					];
					for (const name of methods) {
						const original = fs[name];
						if (typeof original !== "function") continue;
						fs[name] = function (...args) {
							const target = typeof args[0] === "string" ? args[0] : "";
							if (target && forbiddenRoots.some((root) => target === root || target.startsWith(root + path.sep))) {
								events.push(name + ":" + (target === sentinelHome ? "$HOME" : "/run/user/..."));
								throw Object.assign(new Error("forbidden isolated fallback path"), { code: "EACCES" });
							}
							return original.apply(this, args);
						};
					}
					delete process.env.XDG_RUNTIME_DIR;
					delete process.env.XDG_DATA_HOME;
					const summary = await import("./src/server/learning-summary.ts");
					const channel = await import("./src/server/learning-channel.ts");
					const summaryPath = summary.learningSummaryPath();
					const read = summary.readLearningSummary(Date.parse("2030-03-05T02:00:00Z"));
					const channelPath = channel.learningChannelPath();
					const status = channel.startLearningChannel();
					await channel.stopLearningChannel();
					let refusal = null;
					try {
						summary.learningSummaryPath({ HOME: sentinelHome, LH_ISOLATED_RUNTIME: "1" });
					} catch (error) {
						refusal = String(error?.message ?? error);
					}
					const normalFallback = summary.learningSummaryPath({ HOME: "/synthetic/home" });
					const unchanged = readRaw(${JSON.stringify(legacySummary)}, "utf8");
					console.log(JSON.stringify({
						summaryPath,
						root: process.env.LH_ISOLATED_RUNTIME_ROOT,
						read,
						channelPath,
						status,
						refusal,
						normalFallback,
						events,
						unchanged,
					}));
				`,
			);
			assert.equal(result.summaryPath, path.join(runtime.root, "xdg-data", "dtudy", "learning-summary.json"));
			assert.equal(result.read.status, "missing");
			assert.equal(result.read.summary, null);
			assert.equal(result.channelPath, null);
			assert.equal(result.status.status, "disabled");
			assert.match(String(result.status.reason), /runtime directory/i);
			assert.match(String(result.refusal), /requires XDG_DATA_HOME|private runtime root/i);
			assert.equal(result.normalFallback, "/synthetic/home/.local/share/dtudy/learning-summary.json");
			assert.deepEqual(result.events, [], "no /run/user or sentinel-home access in isolated runtime");
			assert.equal(result.unchanged, '{"sentinel":"must-not-read"}');
		} finally {
			runtime.cleanup();
		}
	});

	it("allows an explicitly supplied synthetic Personal System endpoint under the isolated network guard", async () => {
		const runtime = createIsolatedRuntime("rt-syn");
		const requests: string[] = [];
		const server = http.createServer((request, response) => {
			const url = request.url ?? "";
			requests.push(url);
			response.setHeader("content-type", "application/json");
			if (url.startsWith("/api/courses")) {
				response.end(JSON.stringify({ items: [{ course: { id: "course_synthetic", name: "Synthetic Course", course_code: "SYN101" } }] }));
			} else if (url.startsWith("/api/learning/planner-input")) {
				response.end(JSON.stringify({ followConfirmed: true, timezone: "Asia/Shanghai", date: "2030-03-05", days: [] }));
			} else {
				response.statusCode = 404;
				response.end(JSON.stringify({ error: "not found" }));
			}
		});
		try {
			const port = await listen(server);
			const result = await runChildAsync(
				{ ...runtime.env, PERSONAL_SYSTEM_PORT: String(port) },
				`
					import { installIsolatedNetworkGuard } from ${JSON.stringify(HELPER_URL)};
					installIsolatedNetworkGuard();
					const ps = await import("./src/server/personal-system.ts");
					const catalog = await ps.readCourseSourceCatalog();
					const planner = await ps.readPsPlannerInput(Date.parse("2030-03-05T02:00:00Z"));
					let externalBlocked = false;
					try { await fetch("https://example.invalid/blocked"); }
					catch (error) { externalBlocked = /blocked in the isolated test runtime/i.test(String(error?.cause ?? error)); }
					console.log(JSON.stringify({ catalog, planner, externalBlocked }));
				`,
			);
			assert.equal(result.catalog.status, "ready", JSON.stringify(result.catalog));
			assert.equal(result.catalog.items[0].id, "course_synthetic");
			assert.equal(result.planner.status, "ready", JSON.stringify(result.planner));
			assert.equal(result.planner.followConfirmed, true);
			assert.equal(result.externalBlocked, true);
			assert.ok(requests.some((url) => url === "/api/courses"));
			assert.ok(requests.some((url) => url.startsWith("/api/learning/planner-input")));
		} finally {
			if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
			runtime.cleanup();
		}
	});
});
