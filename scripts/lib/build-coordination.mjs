/**
 * Coordination for isolated production builds and the shared checkout outputs
 * they publish (`.next`, `.next/standalone`, `core-plugins`, plugin authoring).
 *
 * `next dev` writes to `.next/dev`, while `next build` replaces `.next`.
 * `core-plugins/`, `public/plugin-authoring/` and `dist/plugin-authoring/`
 * are also read by a running development server. Build entry points acquire
 * one fail-closed lock and refuse to run while the checkout dev server is
 * active. Direct `next build` is checked from next.config.ts as well.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

export const BUILD_LOCK_TOKEN_ENV = "LH_BUILD_LOCK_TOKEN";
export const BUILD_LOCK_RELATIVE = path.join(".next", "cache", "dtudy-build.lock");
export const CHECKOUT_DEV_LOCK_RELATIVE = path.join(".next", "dev", "lock");

/** Reserved top-level paths and `.next/` entries that must not hold a private distDir. */
const RESERVED_TEST_DIST_ROOTS = new Set([
	"dist",
	"public",
	"node_modules",
	".git",
	"core-plugins",
	"build",
	"data",
	"app",
	"components",
	"src",
	"scripts",
	"lib",
	"plugins",
	"tests",
	"docs",
	"electron",
	"examples",
	"skills",
	"types",
]);
const RESERVED_NEXT_SUBPATHS = new Set(["dev", "standalone", "cache", "diagnostics", "lock", "trace", "types"]);

/** Host values needed to fetch fonts and run local compilers/toolchains.
 * Everything else (keys, model settings, real data/auth paths, dotenv flags)
 * stays out of build child environments. */
const HOST_TOOLING_ENV = [
	"npm_execpath",
	"npm_node_execpath",
	"NODE",
	"NEXT_FONT_GOOGLE_MOCKED_RESPONSES",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"all_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
];

/** Whether a PID currently exists on this machine. */
export function isProcessAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

function readDevLock(root, lockFile) {
	let raw;
	try {
		raw = fs.readFileSync(lockFile, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return null;
		return { file: lockFile, pid: null, indeterminate: true };
	}
	let info;
	try {
		info = JSON.parse(raw);
	} catch {
		return { file: lockFile, pid: null, indeterminate: true };
	}
	const pid = Number(info?.pid);
	if (!Number.isInteger(pid) || pid <= 0) return { file: lockFile, pid: null, indeterminate: true };
	if (!isProcessAlive(pid)) return null;
	return { file: lockFile, pid };
}

/**
 * Return details when a live dev server or private test Next runtime is active.
 * @param {string} root
 * @returns {{ file: string, pid: number | null, indeterminate?: boolean, staged?: boolean } | null}
 */
export function activeCheckoutDev(root) {
	root = path.resolve(root);
	const defaultLock = readDevLock(root, path.join(root, CHECKOUT_DEV_LOCK_RELATIVE));
	if (defaultLock) return defaultLock;
	const nextDir = path.join(root, ".next");
	let entries;
	try {
		entries = fs.readdirSync(nextDir, { withFileTypes: true });
	} catch (error) {
		if (error?.code === "ENOENT") return null;
		return { file: nextDir, pid: null, indeterminate: true };
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const child = path.join(nextDir, entry.name);
		const privateDev = readDevLock(root, path.join(child, "dev", "lock"));
		if (privateDev) return privateDev;
		// A staged production bundle owned by a live smoke/test process.
		const owner = /-([0-9]+)-[0-9a-f]+$/.exec(entry.name);
		if (owner && entry.name.startsWith("dtudy-test-") && isProcessAlive(Number(owner[1]))) {
			return { file: child, pid: Number(owner[1]), staged: true };
		}
	}
	return null;
}

/** @param {string} root */
export function assertNoActiveCheckoutDev(root) {
	const active = activeCheckoutDev(root);
	if (!active) return;
	const detail = active.pid ? ` (PID ${active.pid})` : " (lock state unknown)";
	const relative = path.relative(path.resolve(root), active.file) || active.file;
	throw new Error(
		`Refusing production build while the checkout dev/test runtime is active${detail}: ${relative}. ` +
		"Stop the dev server first; .next/standalone, core-plugins and plugin authoring are shared with the development checkout.",
	);
}

function lockExistsOrThrow(root, lockFile, action) {
	let raw;
	try {
		raw = fs.readFileSync(lockFile, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return;
		throw error;
	}
	let info = null;
	try {
		info = JSON.parse(raw);
	} catch {
		// Unreadable/partial lock state fails closed.
	}
	const pid = Number(info?.pid);
	const owner = Number.isInteger(pid) && pid > 0
		? ` (PID ${pid}${info?.kind ? `, ${info.kind}` : ""})`
		: "";
	const stale = Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)
		? " The lock appears stale (owner is not running); remove it after confirming no build is running."
		: "";
	throw new Error(
		`Refusing ${action}: another build holds ${path.relative(path.resolve(root), lockFile) || lockFile}${owner}.${stale} ` +
		"Stop the other build before starting a new one.",
	);
}

/**
 * Refuse a dev/start server while a build coordinator holds the build lock.
 * @param {string} root
 * @param {{ env?: Record<string, string | undefined> }} [options]
 */
export function assertNoActiveBuildLock(root, { env = process.env } = {}) {
	if (env.LH_BUILD_ISOLATED === "1") return;
	lockExistsOrThrow(root, path.join(path.resolve(root), BUILD_LOCK_RELATIVE), "next dev/start");
}

/**
 * Check that a direct `next build` is safe. Isolated builds hold this lock themselves.
 * @param {string} root
 * @param {{ env?: Record<string, string | undefined> }} [options]
 */
export function assertProductionBuildAllowed(root, { env = process.env } = {}) {
	assertNoActiveCheckoutDev(root);
	if (env.LH_BUILD_ISOLATED === "1") return;
	lockExistsOrThrow(root, path.join(path.resolve(root), BUILD_LOCK_RELATIVE), "direct next build");
}

/**
 * Acquire the exclusive repository build lock.
 * Child build scripts inherit an already-held lock via LH_BUILD_LOCK_TOKEN.
 * @param {string} root
 * @param {{ kind?: string, env?: Record<string, string | undefined> }} [options]
 */
export function acquireBuildLock(root, { kind = "build", env = process.env } = {}) {
	root = path.resolve(root);
	const lockFile = path.join(root, BUILD_LOCK_RELATIVE);
	const inherited = env[BUILD_LOCK_TOKEN_ENV];
	if (inherited) {
		let existing = null;
		try {
			existing = JSON.parse(fs.readFileSync(lockFile, "utf8"));
		} catch {
			// Fall through to the mismatch error below.
		}
		const pid = Number(existing?.pid);
		if (!existing || existing.token !== inherited || !Number.isInteger(pid) || !isProcessAlive(pid)) {
			throw new Error(`Refusing ${kind}: inherited build lock is missing or does not match ${lockFile}`);
		}
		return { lockFile, token: inherited, inherited: true, release() {} };
	}

	fs.mkdirSync(path.dirname(lockFile), { recursive: true });
	const token = randomUUID();
	let fd;
	try {
		fd = fs.openSync(lockFile, "wx", 0o600);
	} catch (error) {
		if (error?.code === "EEXIST") lockExistsOrThrow(root, lockFile, kind);
		throw error;
	}
	try {
		fs.writeFileSync(fd, JSON.stringify({
			version: 1,
			pid: process.pid,
			kind,
			token,
			startedAt: new Date().toISOString(),
		}) + "\n");
	} catch (error) {
		try { fs.closeSync(fd); } catch { /* best effort */ }
		try { fs.unlinkSync(lockFile); } catch { /* best effort */ }
		throw error;
	}
	fs.closeSync(fd);

	let released = false;
	let onExit;
	const release = () => {
		if (released) return;
		released = true;
		if (onExit) process.removeListener("exit", onExit);
		try {
			const current = JSON.parse(fs.readFileSync(lockFile, "utf8"));
			if (current?.token === token) fs.unlinkSync(lockFile);
		} catch {
			// Missing or already-replaced lock: nothing to clean up.
		}
	};
	onExit = () => release();
	process.once("exit", onExit);
	return { lockFile, token, inherited: false, release };
}

/**
 * Build a minimal child environment based on a private isolated runtime.
 * Callers can supply explicit overrides AFTER the runtime env; ambient keys,
 * host data/auth paths and secrets are never copied.
 * @param {{ env: Record<string, string | undefined> }} runtime
 * @param {{ hostEnv?: Record<string, string | undefined>, overrides?: Record<string, string | undefined>, nextBuild?: boolean }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function createBuildEnvironment(runtime, { hostEnv = process.env, overrides = {}, nextBuild = false } = {}) {
	if (!runtime || typeof runtime.env !== "object" || !runtime.env) {
		throw new TypeError("createBuildEnvironment requires an isolated runtime");
	}
	const env = {
		...runtime.env,
		LH_BUILD_ISOLATED: "1",
		NODE_ENV: "production",
		NEXT_TELEMETRY_DISABLED: "1",
	};
	if (nextBuild) {
		// The installed Next env loader honors this to avoid applying repository
		// .env* values on top of the isolated build environment.
		env.__NEXT_PROCESSED_ENV = "1";
	}
	for (const name of HOST_TOOLING_ENV) {
		const value = hostEnv?.[name];
		if (typeof value === "string" && value.length > 0) env[name] = value;
	}
	for (const [name, value] of Object.entries(overrides)) {
		if (value === undefined) delete env[name];
		else env[name] = String(value);
	}
	return env;
}

/**
 * Validate `LH_TEST_DIST_DIR` as a private, repository-contained dev output dir.
 * @param {string} root
 * @param {unknown} raw
 * @returns {string | undefined}
 */
export function resolveTestDistDir(root, raw) {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new Error("LH_TEST_DIST_DIR must be a string");
	const value = raw.trim();
	if (!value) {
		if (raw.length === 0) return undefined;
		throw new Error("LH_TEST_DIST_DIR must not be blank");
	}
	if (value.includes("\0")) throw new Error("LH_TEST_DIST_DIR must not contain NUL bytes");
	const rootResolved = path.resolve(root);
	const resolved = path.resolve(rootResolved, value);
	const relative = path.relative(rootResolved, resolved);
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error(`LH_TEST_DIST_DIR must stay inside the repository: ${value}`);
	}
	const parts = relative.split(path.sep);
	if (RESERVED_TEST_DIST_ROOTS.has(parts[0])) {
		throw new Error(`LH_TEST_DIST_DIR must not use shared/reserved directory: ${parts[0]}`);
	}
	if (parts[0] === ".next") {
		if (parts.length < 2 || RESERVED_NEXT_SUBPATHS.has(parts[1])) {
			throw new Error(`LH_TEST_DIST_DIR must be a private subdirectory under .next: ${value}`);
		}
	}
	let current = rootResolved;
	for (let index = 0; index < parts.length; index++) {
		current = path.join(current, parts[index]);
		let stat;
		try {
			stat = fs.lstatSync(current);
		} catch (error) {
			if (error?.code === "ENOENT") break;
			throw error;
		}
		if (stat.isSymbolicLink()) throw new Error(`Refusing LH_TEST_DIST_DIR symlink: ${path.join(...parts.slice(0, index + 1))}`);
		if (index === parts.length - 1 && !stat.isDirectory()) {
			throw new Error(`LH_TEST_DIST_DIR already exists and is not a directory: ${value}`);
		}
		if (index < parts.length - 1 && !stat.isDirectory()) {
			throw new Error(`LH_TEST_DIST_DIR parent is not a directory: ${path.join(...parts.slice(0, index + 1))}`);
		}
	}
	return parts.join("/");
}

/**
 * Execute a child process synchronously; tests may inject `run`.
 * @param {{ executable?: string, args: string[], cwd: string, env?: Record<string, string | undefined>, stdio?: import("node:child_process").StdioOptions, run?: Function }} options
 */
export function executeCommand({ executable = process.execPath, args, cwd, env, stdio = "inherit", run = spawnSync }) {
	const result = run(executable, args, { cwd, env, stdio });
	if (!result || typeof result !== "object") return result;
	if (result.error) throw result.error;
	if (result.status !== 0) {
		const label = [path.basename(executable), ...args.slice(0, 2)].join(" ");
		throw new Error(`Command failed (${result.signal ?? result.status}): ${label}`);
	}
	return result;
}
