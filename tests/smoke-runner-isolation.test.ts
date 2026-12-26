/** Focused synthetic regressions for isolated smoke/test runner helpers. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createIsolatedRuntime } from "../scripts/lib/isolated-runtime.mjs";
import { isolatedBrowserArgs, isolatedBrowserEnv } from "../scripts/lib/isolated-browser.mjs";
import { probeEnv } from "../scripts/smoke-demo-runtime.mjs";
import { createPluginSmokeFixture } from "../scripts/smoke-plugin-runtime.mjs";
import { createIsolatedNextWorkspace, createNextTestOutput, stageProductionBuild } from "../scripts/smoke-next-runtime.mjs";
import { resolveTestDistDir } from "../scripts/lib/build-coordination.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("isolated smoke/test runner helpers", () => {
	it("probeEnv keeps child env minimal and refuses ambient secrets/proxies/live paths", () => {
		const original = {
			PATH: "/bin",
			API_KEY: "fake-secret",
			HTTP_PROXY: "http://127.0.0.1:9",
			HTTPS_PROXY: "http://127.0.0.1:9",
			PERSONAL_SYSTEM_PORT: "3456",
			LH_DEV_URL: "http://localhost:3000",
			LH_DATA_DIR: "/real/data",
			LH_AUTH_FILE: "/real/auth.json",
			NODE_OPTIONS: "--require /real/hook.cjs",
			NODE_PATH: "/outside",
		};
		const env = probeEnv(original, "/scratch");
		for (const key of ["API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "NODE_OPTIONS", "NODE_PATH", "LH_DEV_URL"]) {
			assert.equal(key in env, false, key);
		}
		assert.equal(env.PATH, "/bin");
		assert.equal(env.HOME, "/scratch");
		assert.equal(env.XDG_CONFIG_HOME, "/scratch/config");
		assert.equal(env.XDG_CACHE_HOME, "/scratch/cache");
		assert.equal(env.XDG_DATA_HOME, "/scratch/xdg-data");
		assert.equal(env.XDG_RUNTIME_DIR, "/scratch/xdg-runtime");
		assert.equal(env.TMPDIR, "/scratch/tmp");
		assert.equal(env.LH_DATA_DIR, "/scratch/data");
		assert.equal(env.LH_AUTH_FILE, "/scratch/auth.json");
		assert.equal(env.LH_ISOLATED_RUNTIME, "1");
		assert.equal(Object.hasOwn(env, "PERSONAL_SYSTEM_PORT"), false, "do not point the isolated app at ambient loopback port 1");
		assert.equal(original.API_KEY, "fake-secret");
	});

	it("stages a production build into a private directory and cleans only its own output", () => {
		const runtime = createIsolatedRuntime("dtudy-smoke-stage-test");
		const root = path.join(runtime.root, "repo");
		const next = path.join(root, ".next");
		const write = (relative: string, content = "fixture") => {
			const file = path.join(next, relative);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, content);
		};
		try {
			write("BUILD_ID", "synthetic-build");
			write("server/app.js");
			write("static/app.js");
			write("cache/huge.bin");
			write("standalone/server.js");
			write("dev/lock");
			write("dtudy-test-sibling-1-abcdef/stale.txt");
			fs.symlinkSync("app.js", path.join(next, "server", "link.js"));

			assert.throws(() => stageProductionBuild("missing", { root: path.join(runtime.root, "no-build") }), /No production build/);
			const staged = stageProductionBuild("fixture", { root });
			try {
				assert.ok(staged.absolute.startsWith(path.join(next, "dtudy-test-fixture-")));
				assert.equal(resolveTestDistDir(root, staged.absolute), path.relative(root, staged.absolute).split(path.sep).join("/"));
				assert.equal(fs.readFileSync(path.join(staged.absolute, "BUILD_ID"), "utf8"), "synthetic-build");
				assert.ok(fs.existsSync(path.join(staged.absolute, "server", "app.js")));
				assert.ok(fs.existsSync(path.join(staged.absolute, "static", "app.js")));
				assert.equal(fs.readlinkSync(path.join(staged.absolute, "server", "link.js")), "app.js");
				for (const excluded of ["cache", "standalone", "dev", "dtudy-test-sibling-1-abcdef"]) {
					assert.equal(fs.existsSync(path.join(staged.absolute, excluded)), false, excluded);
				}
				// The shared source build is untouched.
				assert.ok(fs.existsSync(path.join(next, "BUILD_ID")));
				assert.ok(fs.existsSync(path.join(next, "cache", "huge.bin")));
			} finally {
				staged.cleanup();
				staged.cleanup();
			}
			assert.equal(fs.existsSync(staged.absolute), false);
			assert.ok(fs.existsSync(path.join(next, "server", "app.js")), "cleanup must not remove source build files");
		} finally {
			runtime.cleanup();
		}
	});

	it("creates unique next scratch paths inside .next and validates labels", () => {
		const runtime = createIsolatedRuntime("dtudy-smoke-output-test");
		const root = path.join(runtime.root, "repo");
		fs.mkdirSync(path.join(root, ".next"), { recursive: true });
		try {
			const first = createNextTestOutput("sample", { root });
			const second = createNextTestOutput("sample", { root });
			try {
				assert.notEqual(first.absolute, second.absolute);
				assert.ok(first.absolute.startsWith(path.join(root, ".next", `dtudy-test-sample-${process.pid}-`)));
				assert.ok(second.absolute.startsWith(path.join(root, ".next", `dtudy-test-sample-${process.pid}-`)));
				fs.mkdirSync(first.absolute);
				fs.writeFileSync(path.join(first.absolute, "fixture"), "synthetic");
				first.cleanup();
				assert.equal(fs.existsSync(first.absolute), false);
			} finally {
				first.cleanup();
				second.cleanup();
			}
			for (const invalid of ["", "../escape", "a/b", "a b"]) {
				assert.throws(() => createNextTestOutput(invalid, { root }), /label/i, invalid);
			}
		} finally {
			runtime.cleanup();
		}
	});


	it("creates a private next dev workspace copy and never mutates checkout config or secrets", () => {
		const runtime = createIsolatedRuntime("dtudy-next-workspace-test");
		const root = path.join(runtime.root, "repo");
		fs.mkdirSync(path.join(root, "node_modules", "fixture"), { recursive: true });
		fs.writeFileSync(path.join(root, "node_modules", "fixture", "package.json"), '{"name":"fixture"}');
		for (const [name, content] of [
			["package.json", '{"name":"fixture"}'],
			["next.config.ts", "export default {};"],
			["tsconfig.json", '{"original":true}'],
			["next-env.d.ts", "original-env"],
			["config.ts", "export const ROOT = import.meta.dirname;"],
			[".env.local", "SYNTHETIC_SECRET=must-not-copy"],
			["auth.json", '{ "synthetic": "must-not-copy" }'],
			["chatgpt-credentials.json", '{ "synthetic": "must-not-copy" }'],
		] as const) {
			fs.writeFileSync(path.join(root, name), content);
		}
		for (const dir of ["app", "components", "lib", "src", "public", "core-plugins", "electron", "plugins/example/src", "scripts", "types"]) {
			fs.mkdirSync(path.join(root, dir), { recursive: true });
		}
		fs.writeFileSync(path.join(root, "app", "page.tsx"), "export default function Page(){return null}");
		fs.writeFileSync(path.join(root, "src", "fixture.ts"), "export const fixture = true;");
		fs.writeFileSync(path.join(root, "public", "fixture.txt"), "fixture");
		fs.writeFileSync(path.join(root, "plugins/example/src/icon.js"), "export const icon = 'fixture';");
		fs.mkdirSync(path.join(root, "plugins/example/dist"), { recursive: true });
		fs.writeFileSync(path.join(root, "plugins/example/dist/ignored.js"), "ignored");
		fs.writeFileSync(path.join(root, "scripts", "fixture.cjs"), "module.exports = {};");
		fs.mkdirSync(path.join(root, "data"), { recursive: true });
		fs.writeFileSync(path.join(root, "data", "private.txt"), "must not copy");
		fs.mkdirSync(path.join(root, "dist"), { recursive: true });
		fs.writeFileSync(path.join(root, "dist", "private.txt"), "must not copy");
		try {
			const workspace = createIsolatedNextWorkspace(runtime, { root, label: "dev-test" });
			assert.equal(workspace.dir, path.join(runtime.root, "dev-test"));
			assert.equal(workspace.nextBin, path.join(root, "node_modules", "next", "dist", "bin", "next"));
			assert.equal(fs.statSync(workspace.dir).mode & 0o777, 0o700);
			for (const name of ["package.json", "next.config.ts", "next.config.original.ts", "tsconfig.json", "next-env.d.ts", "config.ts", "app/page.tsx", "src/fixture.ts", "public/fixture.txt", "plugins/example/src/icon.js", "scripts/fixture.cjs"]) {
				assert.ok(fs.existsSync(path.join(workspace.dir, name)), name);
			}
			for (const absent of [".env.local", "auth.json", "chatgpt-credentials.json", "data", "dist", ".next", "plugins/example/dist"]) {
				assert.equal(fs.existsSync(path.join(workspace.dir, absent)), false, absent);
			}
			const wrapperConfig = fs.readFileSync(path.join(workspace.dir, "next.config.ts"), "utf8");
			assert.match(wrapperConfig, /turbopackAdditionalRoots/);
			assert.match(wrapperConfig, /dtudy_dependencies/);
			assert.equal(wrapperConfig.includes(JSON.stringify(path.resolve(root))), true);
			assert.equal(fs.lstatSync(path.join(workspace.dir, "node_modules")).isSymbolicLink(), true);
			assert.equal(fs.realpathSync(path.join(workspace.dir, "node_modules")), fs.realpathSync(path.join(root, "node_modules")));

			// Next dev rewrites these in its project dir; that must stay in the copy.
			fs.writeFileSync(path.join(workspace.dir, "tsconfig.json"), "mutated-copy");
			fs.writeFileSync(path.join(workspace.dir, "next-env.d.ts"), "mutated-copy");
			fs.writeFileSync(path.join(workspace.dir, "AGENTS.md"), "mutated-copy");
			fs.mkdirSync(path.join(workspace.dir, ".next"), { recursive: true });
			fs.writeFileSync(path.join(workspace.dir, ".next", "output"), "mutated-copy");
			assert.equal(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"), '{"original":true}');
			assert.equal(fs.readFileSync(path.join(root, "next-env.d.ts"), "utf8"), "original-env");
			assert.equal(fs.existsSync(path.join(root, "AGENTS.md")), false);
			assert.equal(fs.existsSync(path.join(root, ".next")), false);
		} finally {
			runtime.cleanup();
		}
		assert.equal(fs.existsSync(root), false);
	});

	it("browser launch defaults stay isolated, loopback-only and deduplicated", () => {
		const runtime = createIsolatedRuntime("dtudy-browser-defaults-test");
		try {
			const args = isolatedBrowserArgs(["--no-sandbox", "--no-proxy-server", "--custom=1"]);
			assert.equal(args.filter((arg) => arg === "--no-sandbox").length, 1);
			assert.equal(args.filter((arg) => arg === "--no-proxy-server").length, 1);
			assert.ok(args.includes("--custom=1"));
			assert.ok(args.includes("--disable-background-networking"));
			assert.ok(args.some((arg) => arg.startsWith("--host-resolver-rules=MAP * ~NOTFOUND")));
			const env = isolatedBrowserEnv(runtime, { EXTRA: "synthetic" });
			assert.equal(env.HOME, runtime.env.HOME);
			assert.equal(env.LH_ISOLATED_RUNTIME, "1");
			assert.equal(env.EXTRA, "synthetic");
			assert.equal("EXTRA" in runtime.env, false);
			assert.throws(() => isolatedBrowserEnv(null), /isolated runtime/i);
		} finally {
			runtime.cleanup();
		}
	});

	it("plugin smoke fixture accepts a separate isolated data directory", () => {
		const runtime = createIsolatedRuntime("dtudy-plugin-layout-test");
		const home = path.join(runtime.root, "separate-home");
		const data = path.join(runtime.root, "separate-data");
		fs.mkdirSync(home);
		fs.mkdirSync(data);
		try {
			const pluginRoot = createPluginSmokeFixture(home, data);
			assert.equal(pluginRoot, path.join(data, "plugins", "native-smoke"));
			assert.ok(fs.existsSync(path.join(pluginRoot, "dist", "manifest.json")));
			assert.ok(fs.existsSync(path.join(pluginRoot, "data", "private.json")));
			assert.ok(fs.existsSync(path.join(data, "chats", "chat_plugin_smoke.json")));
			assert.ok(fs.existsSync(path.join(data, "graph", "nodes.jsonl")));
			assert.equal(fs.existsSync(path.join(home, "data")), false, "custom data directory must not fall back to home/data");
		} finally {
			runtime.cleanup();
		}
	});

	it("ui-snapshots refuses an unsupported external target before starting a runtime or browser", () => {
		const runtime = createIsolatedRuntime("dtudy-ui-snapshots-guard-test");
		try {
			const result = spawnSync(
				process.execPath,
				["--import", "tsx", path.join(REPO_ROOT, "scripts/ui-snapshots.mjs"), "--base-url", "https://example.invalid"],
				{ cwd: REPO_ROOT, env: { ...runtime.env }, encoding: "utf8", timeout: 20_000 },
			);
			assert.equal(result.status, 2, `${result.stdout}${result.stderr}`);
			assert.match(result.stderr, /Unsupported --base-url host/);
			assert.equal(result.stdout.trim(), "");
		} finally {
			runtime.cleanup();
		}
	});
});
