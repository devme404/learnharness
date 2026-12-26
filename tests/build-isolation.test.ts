/** Build/dev isolation, sanitized build env and private test distDir contracts. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";
import { createIsolatedRuntime } from "../scripts/lib/isolated-runtime.mjs";
import {
	BUILD_LOCK_RELATIVE,
	BUILD_LOCK_TOKEN_ENV,
	CHECKOUT_DEV_LOCK_RELATIVE,
	acquireBuildLock,
	activeCheckoutDev,
	assertNoActiveCheckoutDev,
	assertProductionBuildAllowed,
	createBuildEnvironment,
	resolveTestDistDir,
} from "../scripts/lib/build-coordination.mjs";
import { buildApp } from "../scripts/build-app.mjs";
import { DESKTOP_BUILDER_ARGS, runDesktopDist } from "../scripts/build-desktop-dist.mjs";
import { createNextConfig } from "../next.config.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function withFixture(run: (root: string) => void) {
	const runtime = createIsolatedRuntime("dtudy-build-fixture");
	const root = path.join(runtime.root, "repo");
	fs.mkdirSync(root, { recursive: true });
	try { run(root); } finally { runtime.cleanup(); }
}

function writeDevLock(root: string, pid: number) {
	const file = path.join(root, CHECKOUT_DEV_LOCK_RELATIVE);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ pid, port: 3000, hostname: "localhost", appUrl: "http://localhost:3000" }));
}

test("build env is private, isolated and does not copy ambient secrets", () => {
	const runtime = createIsolatedRuntime("dtudy-build-env-test");
	try {
		const hostEnv = {
			PATH: runtime.env.PATH,
			npm_execpath: "/fixture/npm-cli.js",
			NEXT_FONT_GOOGLE_MOCKED_RESPONSES: "/fixture/fonts.cjs",
			HTTPS_PROXY: "http://proxy.invalid",
			OPENROUTER_API_KEY: "synthetic-ambient-key",
			CSC_LINK: "synthetic-ambient-signing-cert",
			LH_DATA_DIR: "/fixture/real-data",
			LH_AUTH_FILE: "/fixture/real-auth.json",
			LH_TEST_DIST_DIR: ".test-dist/ambient-leak",
			NODE_OPTIONS: "--require /fixture/ambient-hook.cjs",
		};
		const env = createBuildEnvironment(runtime, { hostEnv });
		assert.equal(env.LH_BUILD_ISOLATED, "1");
		assert.equal(env.NODE_ENV, "production");
		assert.equal(env.NEXT_TELEMETRY_DISABLED, "1");
		assert.equal(env.LH_IGNORE_ENV_KEYS, "1");
		assert.equal(env.LH_ISOLATED_RUNTIME, "1");
		assert.equal(env.HOME, runtime.env.HOME);
		assert.equal(env.TMPDIR, runtime.env.TMPDIR);
		assert.equal(env.XDG_RUNTIME_DIR, runtime.env.XDG_RUNTIME_DIR);
		assert.equal(env.LH_DATA_DIR, runtime.env.LH_DATA_DIR);
		assert.equal(env.LH_AUTH_FILE, runtime.env.LH_AUTH_FILE);
		assert.equal(env.npm_execpath, "/fixture/npm-cli.js");
		assert.equal(env.NEXT_FONT_GOOGLE_MOCKED_RESPONSES, "/fixture/fonts.cjs");
		assert.equal(env.HTTPS_PROXY, "http://proxy.invalid");
		for (const forbidden of ["OPENROUTER_API_KEY", "CSC_LINK", "LH_TEST_DIST_DIR", "NODE_OPTIONS"]) {
			assert.equal(Object.hasOwn(env, forbidden), false, forbidden);
		}
		assert.equal(env.__NEXT_PROCESSED_ENV, undefined);

		const nextEnv = createBuildEnvironment(runtime, { hostEnv, nextBuild: true });
		assert.equal(nextEnv.__NEXT_PROCESSED_ENV, "1");
		assert.equal(nextEnv.LH_DATA_DIR, runtime.env.LH_DATA_DIR);
	} finally {
		runtime.cleanup();
	}
});

test("Next dotenv loading cannot apply repository .env files to the isolated build env", () => {
	const runtime = createIsolatedRuntime("dtudy-dotenv-build-test");
	try {
		const fixture = path.join(runtime.root, "env-fixture");
		fs.mkdirSync(fixture);
		fs.writeFileSync(path.join(fixture, ".env.local"), "LH_DOTENV_SENTINEL=synthetic-dotenv-value\n");
		const nextEnv = createBuildEnvironment(runtime, { hostEnv: process.env, nextBuild: true });
		const script = `
			import { createRequire } from "node:module";
			const require = createRequire(${JSON.stringify(path.join(REPO_ROOT, "package.json"))});
			const { loadEnvConfig } = require("@next/env");
			loadEnvConfig(${JSON.stringify(fixture)}, false, { warn() {}, info() {}, error() {} });
			process.stdout.write(JSON.stringify({ sentinel: process.env.LH_DOTENV_SENTINEL ?? null }));
		`;
		const runChild = (env: NodeJS.ProcessEnv) => spawnSync(
			process.execPath,
			["--input-type=module", "-e", script],
			{ cwd: fixture, env, encoding: "utf8" },
		);
		const guarded = runChild(nextEnv as NodeJS.ProcessEnv);
		assert.equal(guarded.status, 0, String(guarded.stderr));
		assert.equal(JSON.parse(guarded.stdout).sentinel, null, "dotenv values must not enter the build env");

		const controlEnv = { ...nextEnv };
		delete controlEnv.__NEXT_PROCESSED_ENV;
		const control = runChild(controlEnv as NodeJS.ProcessEnv);
		assert.equal(control.status, 0, String(control.stderr));
		assert.equal(JSON.parse(control.stdout).sentinel, "synthetic-dotenv-value", "positive control demonstrates the loader would otherwise apply .env.local");
	} finally {
		runtime.cleanup();
	}
});

test("LH_TEST_DIST_DIR accepts only private repo-contained directories", () => {
	withFixture(root => {
		assert.equal(resolveTestDistDir(root, undefined), undefined);
		assert.equal(resolveTestDistDir(root, ""), undefined);
		assert.equal(resolveTestDistDir(root, ".test-dist/run-1"), ".test-dist/run-1");
		assert.equal(resolveTestDistDir(root, path.join(root, ".test-dist", "absolute-run")), ".test-dist/absolute-run");
		assert.equal(resolveTestDistDir(root, ".next/dtudy-test-run"), ".next/dtudy-test-run");
		assert.equal(resolveTestDistDir(root, path.join(root, ".next", "dtudy-test-abs")), ".next/dtudy-test-abs");
		for (const invalid of ["../outside", "/tmp/outside", ".", ".next", ".next/dev", ".next/dev/x", ".next/cache/x", ".next/standalone/x", "public/x", "node_modules/x", "core-plugins/x", ".git/x", "dist/x"]) {
			assert.throws(() => resolveTestDistDir(root, invalid), /LH_TEST_DIST_DIR|Refusing/, invalid);
		}
		assert.throws(() => resolveTestDistDir(root, "   "), /blank/);
		assert.throws(() => resolveTestDistDir(root, ".test-dist/bad\0path"), /NUL/);
		fs.mkdirSync(path.join(root, "outside"));
		fs.mkdirSync(path.join(root, ".test-dist"));
		fs.symlinkSync(path.join(root, "outside"), path.join(root, ".test-dist", "linked"), "dir");
		assert.throws(() => resolveTestDistDir(root, ".test-dist/linked/run"), /symlink/);
		fs.writeFileSync(path.join(root, ".test-dist", "file"), "fixture");
		assert.throws(() => resolveTestDistDir(root, ".test-dist/file"), /not a directory/);
	});
});

test("next.config honors LH_TEST_DIST_DIR for dev and staged start, and keeps production build clean", () => {
	withFixture(root => {
		const env = { NODE_ENV: "production", LH_TEST_DIST_DIR: ".next/dtudy-test-run-1" };
		const dev = createNextConfig({ root, phase: PHASE_DEVELOPMENT_SERVER, env });
		assert.equal(dev.distDir, ".next/dtudy-test-run-1");
		assert.deepEqual(Object.keys(dev.env ?? {}).sort(), ["LH_HOMEPAGE", "LH_VERSION"]);

		const start = createNextConfig({ root, phase: PHASE_PRODUCTION_SERVER, env });
		assert.equal(start.distDir, ".next/dtudy-test-run-1");
		assert.deepEqual(Object.keys(start.env ?? {}).sort(), ["LH_HOMEPAGE", "LH_VERSION"]);

		const production = createNextConfig({ root, phase: PHASE_PRODUCTION_BUILD, env });
		assert.equal(production.distDir, undefined);
		const serialized = JSON.stringify(production);
		assert.equal(serialized.includes(".next/dtudy-test-run-1"), false);
		assert.equal(serialized.includes("LH_TEST_DIST_DIR"), false);
		assert.equal(serialized.includes("LH_BUILD_ISOLATED"), false);

		assert.throws(() => createNextConfig({
			root,
			phase: PHASE_DEVELOPMENT_SERVER,
			env: { NODE_ENV: "production", LH_TEST_DIST_DIR: "../escape" },
		}), /LH_TEST_DIST_DIR/);
	});
});

test("active dev locks block build coordinators and direct next builds before changes", () => {
	withFixture(root => {
		writeDevLock(root, process.pid);
		assert.equal(activeCheckoutDev(root)?.pid, process.pid);
		assert.throws(() => assertNoActiveCheckoutDev(root), /checkout dev\/test runtime is active/);
		assert.throws(() => assertProductionBuildAllowed(root, { env: { NODE_ENV: "production" } }), /checkout dev\/test runtime is active/);
		assert.throws(() => createNextConfig({ root, phase: PHASE_PRODUCTION_BUILD, env: { NODE_ENV: "production" } }), /checkout dev\/test runtime is active/);

		let calls = 0;
		assert.throws(() => buildApp({ root, hostEnv: {}, run: () => { calls++; return { status: 0 }; } }), /checkout dev\/test runtime is active/);
		assert.equal(calls, 0, "dev conflict must stop before plugin or Next builds");
		assert.equal(fs.existsSync(path.join(root, BUILD_LOCK_RELATIVE)), false);
		assert.equal(fs.existsSync(path.join(root, "core-plugins")), false);
		assert.equal(fs.existsSync(path.join(root, "public", "plugin-authoring")), false);

		// Private smoke dev output locks and live staged test bundles are protected too.
		const privateDevLock = path.join(root, ".next", "dtudy-test-private", "dev", "lock");
		fs.mkdirSync(path.dirname(privateDevLock), { recursive: true });
		fs.writeFileSync(privateDevLock, JSON.stringify({ pid: process.pid }));
		assert.equal(activeCheckoutDev(root)?.pid, process.pid);
		fs.rmSync(path.join(root, ".next"), { recursive: true, force: true });
		const staged = path.join(root, ".next", `dtudy-test-staged-${process.pid}-abcdef`);
		fs.mkdirSync(staged, { recursive: true });
		assert.equal(activeCheckoutDev(root)?.staged ?? false, true);
		fs.rmSync(path.join(root, ".next"), { recursive: true, force: true });

		const finished = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
		assert.equal(finished.status, 0);
		writeDevLock(root, Number(finished.stdout));
		assert.equal(activeCheckoutDev(root), null, "a dead owner PID is treated as stale");
		fs.writeFileSync(path.join(root, CHECKOUT_DEV_LOCK_RELATIVE), "partial");
		assert.equal(activeCheckoutDev(root)?.indeterminate ?? false, true);
		assert.throws(() => assertNoActiveCheckoutDev(root), /checkout dev\/test runtime is active/);
	});
});

test("build lock is exclusive, only inheritable with the matching token, and idempotently released", () => {
	withFixture(root => {
		const first = acquireBuildLock(root, { kind: "test build", env: {} });
		assert.equal(first.inherited, false);
		try {
			assert.throws(() => acquireBuildLock(root, { kind: "second build", env: {} }), /another build holds .*test build/);
			const inherited = acquireBuildLock(root, { kind: "child", env: { [BUILD_LOCK_TOKEN_ENV]: first.token } });
			assert.equal(inherited.inherited, true);
			inherited.release();
			assert.equal(fs.existsSync(first.lockFile), true, "a child release must not remove the parent's lock");
			assert.throws(() => acquireBuildLock(root, { kind: "bad child", env: { [BUILD_LOCK_TOKEN_ENV]: "wrong-token" } }), /inherited build lock/);
			assert.throws(() => createNextConfig({ root, phase: PHASE_PRODUCTION_BUILD, env: { NODE_ENV: "production" } }), /another build holds/);
			assert.throws(() => createNextConfig({ root, phase: PHASE_DEVELOPMENT_SERVER, env: { NODE_ENV: "development" } }), /another build holds/);
			const isolated = createNextConfig({ root, phase: PHASE_PRODUCTION_BUILD, env: { NODE_ENV: "production", LH_BUILD_ISOLATED: "1" } });
			assert.equal(isolated.distDir, undefined);
		} finally {
			first.release();
		}
		assert.equal(fs.existsSync(path.join(root, BUILD_LOCK_RELATIVE)), false);
		first.release();
		const again = acquireBuildLock(root, { env: {} });
		again.release();
	});
});

test("npm build runs plugin and Next stages in one isolated env and always releases the lock", () => {
	withFixture(root => {
		const calls: Array<{ executable: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
		let runtimeHome: string | undefined;
		buildApp({
			root,
			nextArgs: ["--debug-prerender"],
			hostEnv: {
				PATH: process.env.PATH,
				npm_execpath: "/fixture/npm-cli.js",
				OPENROUTER_API_KEY: "synthetic-host-key",
				CSC_LINK: "synthetic-host-cert",
				LH_DATA_DIR: "/fixture/host-data",
			},
			run: (executable: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
				calls.push({ executable, args, env: options.env });
				runtimeHome = options.env.HOME;
				return { status: 0 };
			},
		});
		assert.equal(calls.length, 3);
		assert.match(calls[0]!.args[0]!, /build-core-plugins\.mjs$/);
		assert.match(calls[1]!.args[0]!, /build-plugin-authoring\.mjs$/);
		assert.match(calls[2]!.args[0]!, /[\\/]next$/);
		assert.deepEqual(calls[2]!.args.slice(1), ["build", "--debug-prerender"]);
		for (const call of calls) {
			assert.equal(call.env.LH_BUILD_ISOLATED, "1");
			assert.equal(call.env.NODE_ENV, "production");
			assert.equal(call.env.LH_IGNORE_ENV_KEYS, "1");
			assert.notEqual(call.env.LH_DATA_DIR, "/fixture/host-data");
			assert.equal(call.env.npm_execpath, "/fixture/npm-cli.js");
			for (const secret of ["OPENROUTER_API_KEY", "CSC_LINK"]) assert.equal(Object.hasOwn(call.env, secret), false, secret);
		}
		assert.ok(calls[0]!.env[BUILD_LOCK_TOKEN_ENV]);
		assert.equal(calls[0]!.env[BUILD_LOCK_TOKEN_ENV], calls[1]!.env[BUILD_LOCK_TOKEN_ENV]);
		assert.equal(calls[0]!.env.__NEXT_PROCESSED_ENV, undefined);
		assert.equal(calls[2]!.env[BUILD_LOCK_TOKEN_ENV], undefined);
		assert.equal(calls[2]!.env.__NEXT_PROCESSED_ENV, "1");
		assert.equal(fs.existsSync(path.join(root, BUILD_LOCK_RELATIVE)), false);
		assert.ok(runtimeHome && !fs.existsSync(runtimeHome), "build runtime must be cleaned up");
	});

	withFixture(root => {
		let calls = 0;
		let runtimeHome: string | undefined;
		assert.throws(() => buildApp({
			root,
			hostEnv: {},
			run: (_executable: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
				calls++;
				runtimeHome = options.env.HOME;
				if (calls === 2) return { status: 1 };
				return { status: 0 };
			},
		}), /Command failed/);
		assert.equal(calls, 2);
		assert.equal(fs.existsSync(path.join(root, BUILD_LOCK_RELATIVE)), false);
		assert.ok(runtimeHome && !fs.existsSync(runtimeHome), "failed build runtime must be cleaned up");
	});
});

test("desktop:dist keeps packaging behavior, isolates build steps, and refuses to clear outputs while dev runs", () => {
	withFixture(root => {
		const distSentinel = path.join(root, "dist", "old.app", "sentinel.txt");
		const standaloneSentinel = path.join(root, ".next", "standalone", "sentinel.txt");
		for (const file of [distSentinel, standaloneSentinel]) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "fixture");
		}
		writeDevLock(root, process.pid);
		let calls = 0;
		assert.throws(() => runDesktopDist({ root, hostEnv: {}, run: () => { calls++; return { status: 0 }; } }), /checkout dev\/test runtime is active/);
		assert.equal(calls, 0);
		assert.equal(fs.existsSync(distSentinel), true);
		assert.equal(fs.existsSync(standaloneSentinel), true);
		fs.rmSync(path.join(root, ".next", "dev"), { recursive: true, force: true });

		const recorded: Array<{ executable: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
		runDesktopDist({
			root,
			hostEnv: {
				PATH: process.env.PATH,
				npm_execpath: "/fixture/npm-cli.js",
				DEVELOPER_DIR: "/fixture/Xcode.app/Contents/Developer",
				CSC_LINK: "synthetic-signing-cert",
				GH_TOKEN: "synthetic-release-token",
			},
			run: (executable: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
				recorded.push({ executable, args, env: options.env });
				return { status: 0 };
			},
		});
		assert.equal(fs.existsSync(distSentinel), false);
		assert.equal(fs.existsSync(standaloneSentinel), false);
		assert.equal(recorded.length, 7);
		const scriptNames = recorded.slice(0, 6).map(call => path.basename(call.args[0] ?? call.executable));
		assert.deepEqual(scriptNames, [
			"build-core-plugins.mjs",
			"build-plugin-authoring.mjs",
			"next",
			"smoke-provider-runtime.mjs",
			"build-server.mjs",
			"smoke-server.mjs",
		]);
		assert.equal(recorded[6]!.executable, "electron-builder");
		assert.deepEqual(recorded[6]!.args, DESKTOP_BUILDER_ARGS);
		assert.deepEqual(recorded[6]!.args, ["--mac", "--arm64"]);
		assert.equal(recorded[6]!.args.includes("--publish"), false, "local desktop:dist must preserve non-publishing arguments");

		for (const call of recorded.slice(0, 6)) {
			assert.equal(call.env.LH_BUILD_ISOLATED, "1");
			assert.equal(call.env.NODE_ENV, "production");
			for (const hostOnly of ["CSC_LINK", "GH_TOKEN"]) assert.equal(Object.hasOwn(call.env, hostOnly), false, hostOnly);
		}
		assert.equal(recorded[0]!.env[BUILD_LOCK_TOKEN_ENV], recorded[1]!.env[BUILD_LOCK_TOKEN_ENV]);
		assert.equal(recorded[4]!.env[BUILD_LOCK_TOKEN_ENV], recorded[0]!.env[BUILD_LOCK_TOKEN_ENV], "build-server inherits the held lock");
		assert.equal(recorded[2]!.env[BUILD_LOCK_TOKEN_ENV], undefined);
		assert.equal(recorded[2]!.env.__NEXT_PROCESSED_ENV, "1");
		assert.equal(recorded[5]!.env.__NEXT_PROCESSED_ENV, undefined);

		const packaging = recorded[6]!.env;
		assert.equal(packaging.DEVELOPER_DIR, "/fixture/Xcode.app/Contents/Developer");
		assert.equal(packaging.APPLE_KEYCHAIN_PROFILE, "LH_NOTARY");
		assert.equal(packaging.APPLE_TEAM_ID, "JS6XN22HY6");
		assert.equal(packaging.CSC_LINK, "synthetic-signing-cert");
		assert.equal(packaging.GH_TOKEN, "synthetic-release-token");
		assert.equal(fs.existsSync(path.join(root, BUILD_LOCK_RELATIVE)), false);
	});
});
