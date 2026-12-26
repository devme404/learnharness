#!/usr/bin/env node
/**
 * Local signed macOS desktop package pipeline.
 *
 * Preserves the dedicated desktop:dist flow while checking the dev/build
 * conflicts before clearing dist/.next/standalone. Build and payload steps use
 * an isolated runtime; signing credentials are passed only to electron-builder.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createIsolatedRuntime } from "./lib/isolated-runtime.mjs";
import {
	BUILD_LOCK_TOKEN_ENV,
	acquireBuildLock,
	assertNoActiveCheckoutDev,
	createBuildEnvironment,
	executeCommand,
} from "./lib/build-coordination.mjs";
import { runIsolatedAppBuild } from "./build-app.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
export const DESKTOP_BUILDER_ARGS = ["--mac", "--arm64"];

/**
 * Host environment for electron-builder only (signing/notary credentials stay here).
 * @param {Record<string, string | undefined>} [hostEnv]
 * @returns {Record<string, string | undefined>}
 */
export function desktopPackagingEnvironment(hostEnv = process.env) {
	return {
		...hostEnv,
		DEVELOPER_DIR: hostEnv.DEVELOPER_DIR || "/Applications/Xcode.app/Contents/Developer",
		APPLE_KEYCHAIN_PROFILE: "LH_NOTARY",
		APPLE_TEAM_ID: "JS6XN22HY6",
	};
}

/**
 * @param {{ root?: string, hostEnv?: Record<string, string | undefined>, run?: Function, nextArgs?: string[] }} [options]
 */
export function runDesktopDist({
	root = ROOT,
	hostEnv = process.env,
	run,
	nextArgs = [],
} = {}) {
	assertNoActiveCheckoutDev(root);
	const lock = acquireBuildLock(root, { kind: "desktop dist" });
	let runtime;
	try {
		assertNoActiveCheckoutDev(root);
		fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
		fs.rmSync(path.join(root, ".next", "standalone"), { recursive: true, force: true });

		runtime = createIsolatedRuntime("dtudy-desktop-build");
		runIsolatedAppBuild({ root, runtime, lock, hostEnv, nextArgs, run });

		const buildEnv = createBuildEnvironment(runtime, { hostEnv });
		const lockedEnv = { ...buildEnv, [BUILD_LOCK_TOKEN_ENV]: lock.token };
		const runNode = (script, args, env) => executeCommand({
			executable: process.execPath,
			args: [script, ...args],
			cwd: root,
			env,
			run,
		});
		runNode(path.join(root, "scripts", "smoke-provider-runtime.mjs"), [], buildEnv);
		runNode(path.join(root, "scripts", "build-server.mjs"), [], lockedEnv);
		runNode(path.join(root, "scripts", "smoke-server.mjs"), [], buildEnv);
		executeCommand({
			executable: "electron-builder",
			args: DESKTOP_BUILDER_ARGS,
			cwd: root,
			env: desktopPackagingEnvironment(hostEnv),
			run,
		});
	} finally {
		runtime?.cleanup();
		lock.release();
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		runDesktopDist();
	} catch (error) {
		console.error("[desktop:dist]", error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
