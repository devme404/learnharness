import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { createIsolatedRuntime, installIsolatedNetworkGuard } from "../scripts/lib/isolated-runtime.mjs";

const helperUrl = new URL("../scripts/lib/isolated-runtime.mjs", import.meta.url).href;
const preloadPath = fileURLToPath(new URL("./setup/isolated-data.ts", import.meta.url));

function runChild(env: NodeJS.ProcessEnv, args: string[], input?: string) {
	const result = spawnSync(process.execPath, args, { env, encoding: "utf8", timeout: 30_000, input });
	assert.equal(result.status, 0, `child failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
	return result;
}

describe("isolated runtime helper", () => {
	it("creates private per-run paths, owner-only modes and an empty auth file", () => {
		const runtime = createIsolatedRuntime();
		const marker = path.join(runtime.env.LH_DATA_DIR!, "fixture.txt");
		try {
			assert.match(path.basename(runtime.root), /^dtudy-test-/);
			assert.ok(
				Buffer.byteLength(path.join(runtime.env.XDG_RUNTIME_DIR!, "dtudy", "learning.sock")) < 108,
				"runtime scratch leaves room for Unix socket paths",
			);
			assert.equal(fs.statSync(runtime.root).mode & 0o777, 0o700);
			assert.equal(runtime.env.LH_ISOLATED_RUNTIME, "1");
			assert.equal(runtime.env.LH_ISOLATED_RUNTIME_ROOT, runtime.root);
			assert.equal(runtime.env.LH_IGNORE_ENV_KEYS, "1");
			assert.equal(runtime.env.NODE_ENV, "test");
			for (const key of ["HOME", "TMPDIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "LH_DATA_DIR"]) {
				const value = runtime.env[key]!;
				assert.ok(value === runtime.root || value.startsWith(runtime.root + path.sep), `${key} is private to the runtime`);
				assert.equal(fs.statSync(value).mode & 0o777, 0o700, `${key} mode`);
				assert.equal(fs.statSync(value).mode & 0o077, 0, `${key} has no group/other access`);
			}
			assert.equal(runtime.env.USERPROFILE, runtime.env.HOME);
			assert.equal(runtime.env.TMP, runtime.env.TMPDIR);
			assert.equal(runtime.env.TEMP, runtime.env.TMPDIR);
			assert.equal(runtime.env.LH_AUTH_FILE, path.join(runtime.root, "auth.json"));
			assert.equal(fs.statSync(runtime.env.LH_AUTH_FILE!).mode & 0o777, 0o600);
			assert.equal(fs.readFileSync(runtime.env.LH_AUTH_FILE!, "utf8"), "{}");
			assert.equal("LH_DESKTOP_SERVER" in runtime.env, false);
			assert.equal("LH_DESKTOP_API_SECRET" in runtime.env, false);

			// Caller overrides are layered after the helper env without mutating it.
			const overridden = { ...runtime.env, EXTRA: "synthetic", NODE_ENV: "production" };
			assert.equal(overridden.EXTRA, "synthetic");
			assert.equal(overridden.NODE_ENV, "production");
			assert.equal(runtime.env.NODE_ENV, "test");
			assert.equal("EXTRA" in runtime.env, false);

			fs.writeFileSync(marker, "private fixture");
			const root = runtime.root;
			runtime.cleanup();
			runtime.cleanup();
			assert.equal(fs.existsSync(root), false, "cleanup removes the whole run root");
		} finally {
			runtime.cleanup();
		}
	});

	it("rejects path-like prefixes", () => {
		for (const prefix of ["", "../escape", "a/b", "a\\b", ".", ".."]) {
			assert.throws(() => createIsolatedRuntime(prefix), /prefix/i);
		}
	});

	it("strips ambient secrets/proxies/model env in child processes and cleans up on exit", () => {
		const runtime = createIsolatedRuntime();
		try {
			const script = `
				import assert from "node:assert/strict";
				import fs from "node:fs";
				import { createIsolatedRuntime } from ${JSON.stringify(helperUrl)};
				const child = createIsolatedRuntime("dtudy-child");
				for (const key of ["OPENAI_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "NODE_OPTIONS", "NODE_PATH", "CUSTOM_OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "LH_DESKTOP_SERVER", "LH_DESKTOP_API_SECRET", "LH_LLAMA_EMBED_URL"]) {
					assert.equal(key in child.env, false, key);
				}
				assert.equal(child.env.HOME, child.env.USERPROFILE);
				assert.equal(child.env.LH_ISOLATED_RUNTIME_ROOT, child.root);
				assert.ok(child.env.HOME.startsWith(child.root));
				assert.ok(child.env.LH_DATA_DIR.startsWith(child.root));
				assert.ok(child.env.XDG_CONFIG_HOME.startsWith(child.root));
				assert.equal(child.env.XDG_CONFIG_HOME, child.root + "/xdg-config");
				fs.writeFileSync(child.env.LH_DATA_DIR + "/fixture.txt", "child data");
				console.log(JSON.stringify({ root: child.root, env: child.env }));
			`;
			const result = runChild({
				...runtime.env,
				HOME: "/real/home",
				XDG_CONFIG_HOME: "/real/config",
				LH_DATA_DIR: "/real/data",
				LH_AUTH_FILE: "/real/auth.json",
				OPENAI_API_KEY: "ambient-secret",
				HTTP_PROXY: "http://127.0.0.1:1",
				HTTPS_PROXY: "http://127.0.0.1:1",
				NODE_OPTIONS: "--no-warnings",
				NODE_PATH: "/outside",
				CUSTOM_OPENAI_API_KEY: "ambient-custom",
				AWS_SECRET_ACCESS_KEY: "ambient-cloud",
				LH_DESKTOP_SERVER: "1",
				LH_DESKTOP_API_SECRET: "d".repeat(64),
				LH_LLAMA_EMBED_URL: "http://127.0.0.1:9",
			}, ["--input-type=module", "-e", script]);
			const parsed = JSON.parse(result.stdout.trim()) as { root: string; env: Record<string, string> };
			assert.equal(fs.existsSync(parsed.root), false, "natural child exit removes its runtime root");
			assert.equal(parsed.env.HOME, path.join(parsed.root, "home"));
			assert.equal(parsed.env.LH_DATA_DIR, path.join(parsed.root, "data"));
			assert.equal(parsed.env.XDG_CONFIG_HOME, path.join(parsed.root, "xdg-config"));
		} finally {
			runtime.cleanup();
		}
	});

	it("guards external fetch/socket/DNS while keeping loopback, Unix sockets and fetch overrides", () => {
		const runtime = createIsolatedRuntime();
		try {
			const script = `
				import assert from "node:assert/strict";
				import fs from "node:fs";
				import http from "node:http";
				import net from "node:net";
				import dnsCallback from "node:dns";
				import dns from "node:dns/promises";
				import { installIsolatedNetworkGuard } from ${JSON.stringify(helperUrl)};
				const guard = installIsolatedNetworkGuard();
				assert.equal(installIsolatedNetworkGuard(), guard);
				assert.equal(dnsCallback.resolve.name, "guardedDnsResolve");
				assert.equal(dns.resolve.name, "guardedPromiseResolve");
				const server = http.createServer((_request, response) => response.end("loopback fixture"));
				await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
				const port = server.address().port;
				try {
					const response = await fetch("http://127.0.0.1:" + port + "/");
					assert.equal(await response.text(), "loopback fixture");
				} finally { await new Promise((resolve) => server.close(resolve)); }

				// Intentional test fetch overrides remain authoritative.
				const realFetch = globalThis.fetch;
				globalThis.fetch = async () => new Response("synthetic override");
				try { assert.equal(await (await fetch("https://example.com/override")).text(), "synthetic override"); }
				finally { globalThis.fetch = realFetch; }

				await assert.rejects(fetch("https://example.com/blocked"), (error) => error instanceof TypeError && /blocked in the isolated test runtime/.test(String(error.cause)));
				await assert.rejects(dns.lookup("example.com"), /blocked in the isolated test runtime/);
				await assert.rejects(new Promise((resolve, reject) => {
					dnsCallback.resolve("example.com", (error) => error ? reject(error) : resolve());
				}), /blocked in the isolated test runtime/);
				await assert.rejects(dns.resolve("example.com"), /blocked in the isolated test runtime/);
				await assert.rejects(new Promise((resolve, reject) => {
					const socket = net.connect(443, "203.0.113.1", () => resolve());
					socket.once("error", reject);
				}), (error) => error.code === "ECONNREFUSED");

				// A custom lookup that resolves loopback remains usable (test control).
				const lookupServer = net.createServer((socket) => socket.end("loopback-lookup"));
				await new Promise((resolve) => lookupServer.listen(0, "127.0.0.1", resolve));
				const lookupPort = lookupServer.address().port;
				try {
					const received = await new Promise((resolve, reject) => {
						const socket = net.connect({ host: "fixture.invalid", port: lookupPort, lookup: (_host, options, callback) => {
							const address = "127.0.0.1";
							if (options?.all) callback(null, [{ address, family: 4 }]);
							else callback(null, address, 4);
						} }, () => {});
						let data = "";
						socket.setEncoding("utf8");
						socket.on("data", (chunk) => { data += chunk; });
						socket.on("end", () => resolve(data));
						socket.on("error", reject);
					});
					assert.equal(received, "loopback-lookup");
				} finally { await new Promise((resolve) => lookupServer.close(resolve)); }

				const socketPath = process.env.LH_DATA_DIR + "/fixture.sock";
				const unixServer = net.createServer((socket) => socket.end("unix fixture"));
				await new Promise((resolve) => unixServer.listen(socketPath, resolve));
				try {
					const received = await new Promise((resolve, reject) => {
						const socket = net.connect(socketPath);
						let data = "";
						socket.setEncoding("utf8");
						socket.on("data", (chunk) => { data += chunk; });
						socket.on("end", () => resolve(data));
						socket.on("error", reject);
					});
					assert.equal(received, "unix fixture");
				} finally {
					await new Promise((resolve) => unixServer.close(resolve));
					fs.rmSync(socketPath, { force: true });
				}
			`;
			runChild({ ...runtime.env }, ["--input-type=module", "-e", script]);
		} finally {
			runtime.cleanup();
		}
	});

	it("preload isolates npm-style test workers and removes its run root on exit", () => {
		const runtime = createIsolatedRuntime();
		try {
			const script = `
				import assert from "node:assert/strict";
				import fs from "node:fs";
				for (const key of ["OPENAI_API_KEY", "HTTP_PROXY", "NODE_OPTIONS", "NODE_PATH", "CUSTOM_OPENAI_API_KEY", "LH_DESKTOP_SERVER", "AWS_SECRET_ACCESS_KEY"]) {
					assert.equal(key in process.env, false, key);
				}
				assert.equal(process.env.LH_ISOLATED_RUNTIME, "1");
				assert.equal("LH_IGNORE_ENV_KEYS" in process.env, false);
				assert.equal(process.env.LH_TEST_ISOLATED_DATA, "1");
				assert.equal(process.env.NODE_ENV, "test");
				const root = process.env.HOME.slice(0, -"/home".length);
				assert.match(root.split("/").at(-1), /^dtudy-test-/);
				assert.equal(process.env.LH_DATA_DIR, root + "/data");
				assert.equal(process.env.XDG_RUNTIME_DIR, root + "/xdg-runtime");
				assert.equal(fs.statSync(root).mode & 0o777, 0o700);
				fs.writeFileSync(process.env.LH_DATA_DIR + "/preload-fixture.txt", "isolated");
				console.log(JSON.stringify({ root }));
			`;
			const result = runChild({
				...runtime.env,
				OPENAI_API_KEY: "ambient-secret",
				HTTP_PROXY: "http://127.0.0.1:1",
				NODE_OPTIONS: "--no-warnings",
				NODE_PATH: "/outside",
				CUSTOM_OPENAI_API_KEY: "ambient-custom",
				LH_DESKTOP_SERVER: "1",
				AWS_SECRET_ACCESS_KEY: "ambient-cloud",
			}, ["--import", preloadPath, "--input-type=module", "-e", script]);
			const parsed = JSON.parse(result.stdout.trim()) as { root: string };
			assert.equal(fs.existsSync(parsed.root), false, "preload exit hook removes its run root");
		} finally {
			runtime.cleanup();
		}
	});

	it("writes a private audit marker only when an audit id is supplied and propagates it to children", () => {
		const runtime = createIsolatedRuntime();
		try {
			assert.equal(fs.existsSync(path.join(runtime.root, ".dtudy-runtime-audit.json")), false);
			const script = `
				import assert from "node:assert/strict";
				import fs from "node:fs";
				import path from "node:path";
				import { createIsolatedRuntime } from ${JSON.stringify(helperUrl)};
				const child = createIsolatedRuntime("dtudy-audit");
				const markerPath = path.join(child.root, ".dtudy-runtime-audit.json");
				const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
				assert.equal(fs.statSync(markerPath).mode & 0o777, 0o600);
				assert.equal(child.env.LH_ISOLATED_RUNTIME_AUDIT_ID, "synthetic-audit-token");
				console.log(JSON.stringify({ root: child.root, marker }));
			`;
			const result = runChild(
				{ ...runtime.env, LH_ISOLATED_RUNTIME_AUDIT_ID: "synthetic-audit-token" },
				["--input-type=module", "-e", script],
			);
			const parsed = JSON.parse(result.stdout.trim()) as {
				root: string;
				marker: { auditId: string; pid: number; prefix: string };
			};
			assert.equal(parsed.marker.auditId, "synthetic-audit-token");
			assert.equal(parsed.marker.prefix, "dtudy-audit");
			assert.equal(fs.existsSync(parsed.root), false);
		} finally {
			runtime.cleanup();
		}
	});

	it("keeps isolated runtime scratch short enough for Unix sockets despite a deep ambient TMPDIR", () => {
		const outer = createIsolatedRuntime();
		try {
			const deep = path.join(outer.env.TMPDIR!, "a".repeat(70), "b".repeat(70), "c".repeat(70));
			fs.mkdirSync(deep, { recursive: true, mode: 0o700 });
			const script = `
				import assert from "node:assert/strict";
				import fs from "node:fs";
				import net from "node:net";
				import path from "node:path";
				import { createIsolatedRuntime } from ${JSON.stringify(helperUrl)};
				const child = createIsolatedRuntime("dtudy-short");
				const runtimeDir = path.join(child.env.XDG_RUNTIME_DIR, "dtudy");
				fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
				fs.chmodSync(runtimeDir, 0o700);
				const socketPath = path.join(runtimeDir, "learning.sock");
				assert.equal(child.root.startsWith(path.resolve(process.env.TMPDIR)), false, "short base ignores deep ambient TMPDIR");
				assert.equal(fs.statSync(child.root).mode & 0o777, 0o700);
				assert.ok(Buffer.byteLength(socketPath) < 108, "socket path fits Linux sun_path: " + socketPath);
				if (process.platform === "linux") {
					const server = net.createServer();
					await new Promise((resolve, reject) => {
						server.once("error", reject);
						server.listen(socketPath, () => { server.off("error", reject); resolve(); });
					});
					assert.equal(fs.lstatSync(socketPath).isSocket(), true);
					await new Promise((resolve) => server.close(resolve));
					fs.rmSync(socketPath, { force: true });
				}
				const root = child.root;
				child.cleanup();
				assert.equal(fs.existsSync(root), false);
				console.log(JSON.stringify({ root, socketPath }));
			`;
			const result = runChild(
				{ ...outer.env, TMPDIR: deep, TMP: deep, TEMP: deep },
				["--input-type=module", "-e", script],
			);
			const parsed = JSON.parse(result.stdout.trim()) as { root: string; socketPath: string };
			assert.ok(Buffer.byteLength(parsed.socketPath) < 108);
			assert.equal(parsed.root.startsWith(deep), false);
			assert.equal(fs.existsSync(parsed.root), false, "child cleanup removes the short private root");
		} finally {
			outer.cleanup();
		}
	});
});
