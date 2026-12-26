/**
 * Throwaway runtime for isolated tests and checks.
 *
 * `createIsolatedRuntime` builds a private directory with owner-only paths and
 * a minimal child-process env. Callers spread `env` and add only the test
 * overrides they intentionally need:
 *
 *   const runtime = createIsolatedRuntime();
 *   spawnSync(executable, args, { env: { ...runtime.env, EXTRA: "synthetic" } });
 *
 * Ambient environment variables (proxies, API/model keys, cloud credentials,
 * NODE_OPTIONS, custom provider/model settings, production auth/data paths)
 * are not copied. PATH is the one host value carried over, because child
 * processes still need read-only binary lookup; callers can override it.
 * `LH_ISOLATED_RUNTIME_ROOT` marks the private root for fallback refusal.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export { installIsolatedNetworkGuard } from "./isolated-network-guard.mjs";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const RUNTIME_AUDIT_ENV = "LH_ISOLATED_RUNTIME_AUDIT_ID";
const RUNTIME_AUDIT_MARKER = ".dtudy-runtime-audit.json";

function makePrivateDirectory(directory) {
	fs.mkdirSync(directory, { recursive: true, mode: DIR_MODE });
	fs.chmodSync(directory, DIR_MODE);
	return directory;
}

function sanitizedPath() {
	const value = process.env.PATH ?? process.env.Path;
	return value && value.length > 0 ? value : path.delimiter === ";" ? "C:\\Windows\\System32;C:\\Windows" : "/usr/local/bin:/usr/bin:/bin";
}

/** Prefer a short real scratch base so private Unix-socket paths stay within
 *  Linux's sun_path limit even when ambient TMPDIR is deeply nested. */
function privateRootBase() {
	const candidates = process.platform === "win32" ? [] : ["/tmp", "/var/tmp", "/dev/shm"];
	candidates.push(os.tmpdir());
	for (const candidate of candidates) {
		try {
			const resolved = fs.realpathSync(candidate);
			const stat = fs.statSync(resolved);
			if (!stat.isDirectory()) continue;
			fs.accessSync(resolved, fs.constants.W_OK | fs.constants.X_OK);
			return resolved;
		} catch {
			// Try the next writable scratch base.
		}
	}
	throw new Error("No writable temporary directory is available for the isolated runtime");
}

/**
 * Create a private, per-run isolated runtime.
 * @param {string} [prefix] safe filename prefix (no path separators)
 * @returns {{ root: string, env: Record<string, string>, cleanup: () => void }}
 */
export function createIsolatedRuntime(prefix = "dtudy-test") {
	if (typeof prefix !== "string" || prefix.length === 0 || /[\\/]/.test(prefix) || prefix === "." || prefix === "..") {
		throw new TypeError("Isolated runtime prefix must be a non-empty filename prefix without path separators");
	}

	const root = fs.mkdtempSync(path.join(/* turbopackIgnore: true */ privateRootBase(), `${prefix}-`));
	fs.chmodSync(root, DIR_MODE);

	const home = makePrivateDirectory(path.join(/* turbopackIgnore: true */ root, "home"));
	const tmp = makePrivateDirectory(path.join(/* turbopackIgnore: true */ root, "tmp"));
	const xdgData = makePrivateDirectory(path.join(/* turbopackIgnore: true */ root, "xdg-data"));
	const xdgConfig = makePrivateDirectory(path.join(/* turbopackIgnore: true */ root, "xdg-config"));
	const xdgCache = makePrivateDirectory(path.join(/* turbopackIgnore: true */ root, "xdg-cache"));
	const xdgRuntime = makePrivateDirectory(path.join(/* turbopackIgnore: true */ root, "xdg-runtime"));
	const data = makePrivateDirectory(path.join(/* turbopackIgnore: true */ root, "data"));
	const authFile = path.join(/* turbopackIgnore: true */ root, "auth.json");
	fs.writeFileSync(authFile, "{}", { mode: FILE_MODE });
	fs.chmodSync(authFile, FILE_MODE);

	const auditId = process.env[RUNTIME_AUDIT_ENV]?.trim();
	if (auditId) {
		const auditMarker = path.join(/* turbopackIgnore: true */ root, RUNTIME_AUDIT_MARKER);
		fs.writeFileSync(auditMarker, JSON.stringify({ auditId, pid: process.pid, prefix }) + "\n", { mode: FILE_MODE });
		fs.chmodSync(auditMarker, FILE_MODE);
	}

	const env = {
		PATH: sanitizedPath(),
		HOME: home,
		USERPROFILE: home,
		TMPDIR: tmp,
		TMP: tmp,
		TEMP: tmp,
		XDG_DATA_HOME: xdgData,
		XDG_CONFIG_HOME: xdgConfig,
		XDG_CACHE_HOME: xdgCache,
		XDG_RUNTIME_DIR: xdgRuntime,
		LH_DATA_DIR: data,
		LH_AUTH_FILE: authFile,
		LH_IGNORE_ENV_KEYS: "1",
		LH_ISOLATED_RUNTIME: "1",
		LH_ISOLATED_RUNTIME_ROOT: root,
		NODE_ENV: "test",
	};
	if (auditId) env[RUNTIME_AUDIT_ENV] = auditId;

	if (process.platform === "win32") {
		// Windows needs its system root/comspec for normal child process startup.
		for (const name of ["SystemRoot", "SYSTEMROOT", "WINDIR", "ComSpec", "COMSPEC", "PATHEXT"]) {
			const value = process.env[name];
			if (value) env[name] = value;
		}
		env.APPDATA = makePrivateDirectory(path.join(/* turbopackIgnore: true */ home, "AppData", "Roaming"));
		env.LOCALAPPDATA = makePrivateDirectory(path.join(/* turbopackIgnore: true */ home, "AppData", "Local"));
	}

	let cleaned = false;
	const onExit = () => cleanup();
	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		process.removeListener("exit", onExit);
		try {
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		} catch {
			// Teardown also runs from the exit hook; never mask the process result.
		}
	};
	process.once("exit", onExit);

	return { root, env, cleanup };
}
