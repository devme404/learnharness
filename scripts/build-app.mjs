#!/usr/bin/env node
/**
 * Isolated production build coordinator.
 *
 * Acquires the repository build lock and refuses while the checkout dev server
 * is running before touching shared outputs (core-plugins, plugin authoring,
 * .next). App build steps run in a private runtime with no ambient keys or
 * real data/auth paths, and Next's dotenv loading is suppressed for the build.
 */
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

const ROOT = path.resolve(import.meta.dirname, "..");

/**
 * Run the three production app build stages with an already-held lock/runtime.
 * @param {{ root?: string, runtime?: { env: Record<string, string | undefined> }, lock?: { token: string }, hostEnv?: Record<string, string | undefined>, nextArgs?: string[], run?: Function }} [options]
 */
export function runIsolatedAppBuild({
	root = ROOT,
	runtime,
	lock,
	hostEnv = process.env,
	nextArgs = [],
	run,
} = {}) {
	if (!runtime) throw new TypeError("runIsolatedAppBuild requires an isolated runtime");
	if (!lock?.token) throw new TypeError("runIsolatedAppBuild requires a held build lock");
	const baseEnv = createBuildEnvironment(runtime, { hostEnv });
	const lockedEnv = { ...baseEnv, [BUILD_LOCK_TOKEN_ENV]: lock.token };
	const runNode = (script, args, env) => executeCommand({
		executable: process.execPath,
		args: [script, ...args],
		cwd: root,
		env,
		run,
	});
	runNode(path.join(root, "scripts", "build-core-plugins.mjs"), [], lockedEnv);
	runNode(path.join(root, "scripts", "build-plugin-authoring.mjs"), [], lockedEnv);
	runNode(
		path.join(root, "node_modules", "next", "dist", "bin", "next"),
		["build", ...nextArgs],
		createBuildEnvironment(runtime, { hostEnv, nextBuild: true }),
	);
}

/**
 * @param {{ root?: string, nextArgs?: string[], hostEnv?: Record<string, string | undefined>, run?: Function }} [options]
 */
export function buildApp({
	root = ROOT,
	nextArgs = process.argv.slice(2),
	hostEnv = process.env,
	run,
} = {}) {
	// Check before locking too: a dev conflict must not create any build files.
	assertNoActiveCheckoutDev(root);
	const lock = acquireBuildLock(root, { kind: "app build" });
	let runtime;
	try {
		assertNoActiveCheckoutDev(root);
		runtime = createIsolatedRuntime("dtudy-build");
		runIsolatedAppBuild({ root, runtime, lock, hostEnv, nextArgs, run });
	} finally {
		runtime?.cleanup();
		lock.release();
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		buildApp();
	} catch (error) {
		console.error("[build]", error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
