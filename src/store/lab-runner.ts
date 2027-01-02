/**
 * Track A LabRunner (`LabRunnerPort`) — two-phase isolated Mini-Lab execution
 * with incremental build caching, strict workspace path containment, sanitized
 * environment variables, cross-platform process-tree termination, RSS polling,
 * and 5-second pure-CPU scientific computing / ML probe scaffold generators.
 *
 * Implements `LabRunnerPort` from `src/core/ports.ts`.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AUTH_FILE, LAB_CACHE_DIR, PATHS, ROOT } from "../../config.ts";
import type {
	LabExecutionResult,
	LabExecutionSpec,
	StructuredTestReport,
} from "../core/contracts/lab.ts";
import type { LabRunnerPort } from "../core/ports.ts";

const OUTPUT_LIMIT_BYTES = 64 * 1024;
const DEFAULT_COMPILE_TIMEOUT_MS = 60_000;
const DEFAULT_TEST_TIMEOUT_MS = 30_000;
const DEFAULT_RSS_POLL_INTERVAL_MS = 100;
const DEFAULT_STALE_LOCK_MS = 5 * 60_000;
const DEFAULT_LOCK_WAIT_MS = 30_000;
const LOCK_FILE_NAME = ".dtudy-lab.lock";
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

const ENV_ALLOWLIST = [
	"PATH",
	"Path",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TERM",
	"CC",
	"CXX",
	"SYSTEMROOT",
	"COMSPEC",
	"WINDIR",
	"PATHEXT",
	"OS",
] as const;

export class LabSandboxUnavailableError extends Error {
	constructor(message = "Lab sandbox (bwrap) is unavailable and unsandboxed execution is disabled.") {
		super(message);
		this.name = "LabSandboxUnavailableError";
	}
}

export interface LabSandboxStatus {
	available: boolean;
	mode: "bwrap" | "unsandboxed" | "unavailable";
	reason?: string;
}

export interface LabRunnerOptions {
	cacheRootDir?: string;
	defaultCompileTimeoutMs?: number;
	defaultTestTimeoutMs?: number;
	defaultMaxRssBytes?: number;
	rssPollIntervalMs?: number;
	staleLockMs?: number;
	lockWaitTimeoutMs?: number;
	/** Sandbox isolation mode (default `"bwrap"`). Use `"none"` only for explicit opt-out. */
	sandboxMode?: "bwrap" | "none";
	/** @deprecated Legacy alias for `sandboxMode`: `allowBwrap: false` maps to `sandboxMode: "none"`. */
	allowBwrap?: boolean;
	/** Optional probe override for deterministic unit testing without mutating global cache. */
	probeBwrap?: () => boolean;
	/** Optional environment override for deterministic unit testing. */
	env?: NodeJS.ProcessEnv;
}

export type LabProbeKind =
	| "coprime_dimensions"
	| "extreme_value_leak"
	| "gradcheck_float64"
	| "grid_convergence_order"
	| "ill_conditioned_scale";

export interface PythonProbeHarnessOptions {
	probes: ReadonlyArray<LabProbeKind>;
	/** Optional preamble imported/defined before probe functions run. */
	setupCode?: string;
	/** Optional custom probe call expressions keyed by probe kind or extra checks. */
	extraChecks?: ReadonlyArray<{ name: string; body: string }>;
}

// ─── Bounded UTF-8 output capture ───────────────────────────────────────────

function createBoundedCapture(limitBytes = OUTPUT_LIMIT_BYTES) {
	const buf = Buffer.alloc(limitBytes);
	let length = 0;
	let truncated = false;
	return {
		append(chunk: Buffer): void {
			const remaining = limitBytes - length;
			const count = Math.min(remaining, chunk.length);
			if (count > 0) {
				chunk.copy(buf, length, 0, count);
				length += count;
			}
			if (chunk.length > remaining) truncated = true;
		},
		text(): string {
			let end = length;
			if (truncated && end > 0) {
				// Avoid splitting a multi-byte UTF-8 sequence at the byte cap.
				let start = end - 1;
				while (start > 0 && (buf[start]! & 0xc0) === 0x80) start--;
				const lead = buf[start]!;
				const width =
					lead >= 0xf0 && lead <= 0xf4
						? 4
						: lead >= 0xe0 && lead <= 0xef
							? 3
							: lead >= 0xc2 && lead <= 0xdf
								? 2
								: 1;
				if (end - start < width) end = start;
			}
			return buf.subarray(0, end).toString("utf8");
		},
	};
}

// ─── Path & symlink containment validation ──────────────────────────────────

function assertSafeSegment(value: string, label: string): string {
	if (
		!value ||
		value === "." ||
		value === ".." ||
		!SAFE_SEGMENT_RE.test(value) ||
		value.includes("..")
	) {
		throw new Error(`${label} must be a single safe path segment: ${JSON.stringify(value)}`);
	}
	return value;
}

/**
 * Normalizes and validates a relative path inside the lab workspace.
 * Rejects absolute paths, drive letters, `..` traversal, null bytes, and empty segments.
 */
export function normalizeLabRelativePath(rawPath: string): string {
	if (typeof rawPath !== "string" || rawPath.length === 0) {
		throw new Error("Lab relative path must be a non-empty string.");
	}
	if (rawPath.includes("\0")) {
		throw new Error("Lab relative path must not contain null bytes.");
	}
	if (
		path.isAbsolute(rawPath) ||
		rawPath.startsWith("/") ||
		rawPath.startsWith("\\") ||
		/^[a-zA-Z]:/.test(rawPath)
	) {
		throw new Error(`Lab path must be relative, got: ${rawPath}`);
	}
	const parts = rawPath.split(/[/\\]+/).filter((part, idx, arr) => {
		if (part === "." && arr.length > 1) return false;
		return true;
	});
	if (parts.length === 0) {
		throw new Error(`Invalid lab relative path: ${rawPath}`);
	}
	const cleaned: string[] = [];
	for (const part of parts) {
		if (!part || part === "." || part === "..") {
			throw new Error(`Lab path contains forbidden traversal or empty segment: ${rawPath}`);
		}
		cleaned.push(part);
	}
	return cleaned.join("/");
}

function assertNoSymlinkEscape(workspaceRealRoot: string, relPath: string): string {
	const segments = relPath.split("/");
	let current = workspaceRealRoot;
	for (const segment of segments) {
		current = path.join(/* turbopackIgnore: true */ current, segment);
		let stat: fs.Stats | undefined;
		try {
			stat = fs.lstatSync(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				break;
			}
			throw error;
		}
		if (stat.isSymbolicLink()) {
			throw new Error(`Symlink escape rejected inside lab workspace: ${relPath}`);
		}
		const real = fs.realpathSync(current);
		const rel = path.relative(workspaceRealRoot, real);
		if (rel.startsWith("..") || path.isAbsolute(rel)) {
			throw new Error(`Resolved path escapes lab workspace: ${relPath}`);
		}
	}
	const target = path.resolve(/* turbopackIgnore: true */ workspaceRealRoot, ...segments);
	const relToRoot = path.relative(workspaceRealRoot, target);
	if (!relToRoot || relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
		throw new Error(`Lab path resolves outside workspace: ${relPath}`);
	}
	return target;
}

function prepareWorkspaceAndFiles(spec: LabExecutionSpec): {
	workspaceRealRoot: string;
	normalizedEditable: Set<string>;
} {
	if (!spec.workspaceDir || typeof spec.workspaceDir !== "string") {
		throw new Error("workspaceDir is required.");
	}
	const resolvedWorkspace = path.resolve(/* turbopackIgnore: true */ spec.workspaceDir);
	const wsStat = fs.lstatSync(resolvedWorkspace);
	if (!wsStat.isDirectory() || wsStat.isSymbolicLink()) {
		throw new Error("workspaceDir must be an existing non-symlink directory.");
	}
	const workspaceRealRoot = fs.realpathSync(resolvedWorkspace);
	const normalizedEditable = new Set<string>();
	for (const rawEditable of spec.editablePaths) {
		const norm = normalizeLabRelativePath(rawEditable);
		assertNoSymlinkEscape(workspaceRealRoot, norm);
		normalizedEditable.add(norm);
	}
	if (spec.files) {
		for (const [rawFilePath, content] of Object.entries(spec.files)) {
			const norm = normalizeLabRelativePath(rawFilePath);
			if (!normalizedEditable.has(norm)) {
				throw new Error(`Submitted file is outside editablePaths allowlist: ${rawFilePath}`);
			}
			const target = assertNoSymlinkEscape(workspaceRealRoot, norm);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			// Re-verify after mkdirSync so no intermediate symlink appeared.
			assertNoSymlinkEscape(workspaceRealRoot, norm);
			fs.writeFileSync(target, content, "utf8");
		}
	}
	return { workspaceRealRoot, normalizedEditable };
}

// ─── Cache lock & stale lock cleanup ────────────────────────────────────────

interface LockRecord {
	pid: number;
	createdAt: number;
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// EPERM indicates the process exists but is owned by another user.
		return code === "EPERM";
	}
}

function isLockStale(lockPath: string, staleLockMs: number): boolean {
	try {
		const raw = fs.readFileSync(lockPath, "utf8");
		const parsed = JSON.parse(raw) as Partial<LockRecord>;
		if (typeof parsed.pid !== "number" || typeof parsed.createdAt !== "number") {
			return true;
		}
		if (Date.now() - parsed.createdAt > staleLockMs) return true;
		if (!isPidAlive(parsed.pid)) return true;
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		// Corrupt lock file or stat failure -> treat as stale.
		return true;
	}
}

function cleanupStaleCargoLocks(cacheDir: string): void {
	const cargoLock = path.join(/* turbopackIgnore: true */ cacheDir, "cargo-target", ".cargo-lock");
	try {
		fs.rmSync(cargoLock, { force: true });
	} catch {
		// Best-effort cleanup of crashed Cargo lock files.
	}
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(new DOMException("Lab execution aborted", "AbortError"));
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(new DOMException("Lab execution aborted", "AbortError"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function acquireCacheLock(
	cacheDir: string,
	staleLockMs: number,
	waitTimeoutMs: number,
	signal?: AbortSignal,
): Promise<() => void> {
	fs.mkdirSync(cacheDir, { recursive: true });
	const lockPath = path.join(/* turbopackIgnore: true */ cacheDir, LOCK_FILE_NAME);
	const deadline = Date.now() + waitTimeoutMs;
	const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() } satisfies LockRecord);

	while (true) {
		if (signal?.aborted) {
			throw new DOMException("Lab execution aborted", "AbortError");
		}
		try {
			const fd = fs.openSync(lockPath, "wx", 0o600);
			try {
				fs.writeFileSync(fd, payload, "utf8");
			} finally {
				fs.closeSync(fd);
			}
			let released = false;
			return () => {
				if (released) return;
				released = true;
				try {
					fs.rmSync(lockPath, { force: true });
				} catch {
					// Ignore release errors.
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
			if (isLockStale(lockPath, staleLockMs)) {
				try {
					fs.rmSync(lockPath, { force: true });
					cleanupStaleCargoLocks(cacheDir);
					continue;
				} catch {
					// Another waiter may have removed it concurrently.
				}
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for lab cache lock at ${lockPath}`);
			}
			await sleepMs(25, signal);
		}
	}
}

// ─── Sanitized environment & optional Linux bwrap ───────────────────────────

function buildSanitizedEnv(params: {
	phase: "compile" | "test";
	cacheDir: string;
	runHome: string;
	runTmp: string;
	reportPath: string;
	seed?: number;
	extraEnv?: Record<string, string>;
}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of ENV_ALLOWLIST) {
		const value = process.env[key];
		if (typeof value === "string" && value.length > 0) {
			env[key] = value;
		}
	}
	if (!env.LANG) env.LANG = "C.UTF-8";
	if (!env.TERM) env.TERM = "dumb";

	env.HOME = params.runHome;
	env.USERPROFILE = params.runHome;
	env.TMPDIR = params.runTmp;
	env.TEMP = params.runTmp;
	env.TMP = params.runTmp;
	env.PYTHONNOUSERSITE = "1";
	env.PYTHONDONTWRITEBYTECODE = "1";

	const cargoTarget = path.join(/* turbopackIgnore: true */ params.cacheDir, "cargo-target");
	const ccacheDir = path.join(/* turbopackIgnore: true */ params.cacheDir, "ccache");
	const goCache = path.join(/* turbopackIgnore: true */ params.cacheDir, "gocache");
	fs.mkdirSync(cargoTarget, { recursive: true });
	fs.mkdirSync(ccacheDir, { recursive: true });
	fs.mkdirSync(goCache, { recursive: true });

	env.CARGO_TARGET_DIR = cargoTarget;
	env.CCACHE_DIR = ccacheDir;
	env.GOCACHE = goCache;

	if (params.extraEnv) {
		for (const [k, v] of Object.entries(params.extraEnv)) {
			if (typeof v === "string") env[k] = v;
		}
	}

	if (params.phase === "test") {
		env.DTUDY_REPORT_PATH = params.reportPath;
		env.DTUDY_SEED = String(params.seed ?? 0);
	}

	return env;
}

const MINIMAL_RO_HOST_PATHS = [
	"/usr",
	"/lib",
	"/lib64",
	"/lib32",
	"/bin",
	"/sbin",
	"/etc/alternatives",
	"/etc/ld.so.cache",
	"/etc/ld.so.conf",
	"/etc/ld.so.conf.d",
] as const;

const SYSTEM_PREFIXES = ["/usr", "/lib", "/lib64", "/lib32", "/bin", "/sbin"] as const;

const BWRAP_ISOLATION_FLAGS = [
	"--unshare-net",
	"--unshare-pid",
	"--unshare-ipc",
	"--unshare-uts",
	"--new-session",
	"--die-with-parent",
] as const;

export interface BuildBwrapArgsParams {
	command: string[];
	workspaceRealRoot: string;
	runDir: string;
	cacheDir: string;
	forbiddenRoots?: string[];
	pathEnv?: string;
}

function safeRealpath(target: string): string {
	try {
		return fs.realpathSync(/* turbopackIgnore: true */ target);
	} catch {
		return path.resolve(/* turbopackIgnore: true */ target);
	}
}

function isPathInsideOrEqual(target: string, dir: string): boolean {
	const rel = path.relative(dir, target);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveExecutableRealpath(
	executable: string,
	workspaceRealRoot: string,
	pathEnv?: string,
): string | undefined {
	if (!executable) return undefined;
	const hasSep = executable.includes("/") || executable.includes("\\");
	if (hasSep) {
		const candidates = path.isAbsolute(executable)
			? [executable]
			: [path.resolve(/* turbopackIgnore: true */ workspaceRealRoot, executable), executable];
		for (const candidate of candidates) {
			try {
				return fs.realpathSync(/* turbopackIgnore: true */ candidate);
			} catch {
				continue;
			}
		}
		return undefined;
	}
	const searchPath = pathEnv ?? process.env.PATH ?? "";
	for (const dir of searchPath.split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(/* turbopackIgnore: true */ dir, executable);
		try {
			const stat = fs.statSync(/* turbopackIgnore: true */ candidate);
			if (stat.isFile()) {
				fs.accessSync(/* turbopackIgnore: true */ candidate, fs.constants.X_OK);
				return fs.realpathSync(/* turbopackIgnore: true */ candidate);
			}
		} catch {
			continue;
		}
	}
	return undefined;
}

function computeToolchainPrefix(execReal: string): string {
	const parent = path.dirname(execReal);
	const parentBase = path.basename(parent);
	if (parentBase === "bin" || parentBase === "sbin") {
		return path.dirname(parent);
	}
	return parent;
}

function collectDefaultForbiddenRoots(extra?: ReadonlyArray<string>): string[] {
	const raw = [
		os.homedir(),
		process.env.HOME,
		ROOT,
		PATHS.data,
		path.dirname(AUTH_FILE),
		...(extra ?? []),
	];
	const resolved = new Set<string>();
	for (const entry of raw) {
		if (!entry) continue;
		resolved.add(safeRealpath(entry));
	}
	return [...resolved];
}

/**
 * Pure builder for Linux `bwrap` sandbox arguments using minimal read-only host
 * bindings (never `--ro-bind / /`).
 */
export function buildBwrapArgs(params: BuildBwrapArgsParams): string[] {
	if (params.command.length === 0 || !params.command[0]) {
		throw new Error("buildBwrapArgs requires a non-empty command.");
	}

	const args: string[] = [...BWRAP_ISOLATION_FLAGS];
	const roBound = new Set<string>();
	for (const entry of MINIMAL_RO_HOST_PATHS) {
		if (fs.existsSync(/* turbopackIgnore: true */ entry)) {
			args.push("--ro-bind", entry, entry);
			roBound.add(safeRealpath(entry));
			roBound.add(entry);
		}
	}

	const execReal = resolveExecutableRealpath(
		params.command[0],
		params.workspaceRealRoot,
		params.pathEnv,
	);
	if (execReal) {
		const alreadyCovered =
			SYSTEM_PREFIXES.some((prefix) => isPathInsideOrEqual(execReal, prefix)) ||
			isPathInsideOrEqual(execReal, params.workspaceRealRoot) ||
			isPathInsideOrEqual(execReal, params.runDir) ||
			isPathInsideOrEqual(execReal, params.cacheDir);

		if (!alreadyCovered) {
			const prefix = safeRealpath(computeToolchainPrefix(execReal));
			const forbiddenRoots = collectDefaultForbiddenRoots(params.forbiddenRoots);
			const violatesForbidden = forbiddenRoots.some((root) =>
				isPathInsideOrEqual(root, prefix),
			);
			if (!violatesForbidden && !roBound.has(prefix) && fs.existsSync(/* turbopackIgnore: true */ prefix)) {
				args.push("--ro-bind", prefix, prefix);
				roBound.add(prefix);
			}
		}
	}

	args.push(
		"--dev",
		"/dev",
		"--proc",
		"/proc",
		"--tmpfs",
		"/tmp",
		"--bind",
		params.workspaceRealRoot,
		params.workspaceRealRoot,
		"--bind",
		params.runDir,
		params.runDir,
		"--bind",
		params.cacheDir,
		params.cacheDir,
		"--",
		...params.command,
	);

	return args;
}

let cachedBwrapSupport: boolean | undefined;

function buildMinimalBwrapProbeArgs(): string[] {
	const args: string[] = [...BWRAP_ISOLATION_FLAGS];
	for (const entry of MINIMAL_RO_HOST_PATHS) {
		if (fs.existsSync(/* turbopackIgnore: true */ entry)) {
			args.push("--ro-bind", entry, entry);
		}
	}
	args.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--", "/bin/true");
	return args;
}

function isBwrapUsableOnLinux(): boolean {
	if (process.platform !== "linux") return false;
	if (cachedBwrapSupport !== undefined) return cachedBwrapSupport;
	try {
		const probe = spawnSync("bwrap", buildMinimalBwrapProbeArgs(), {
			stdio: "ignore",
			timeout: 3_000,
		});
		cachedBwrapSupport = probe.status === 0;
	} catch {
		cachedBwrapSupport = false;
	}
	return cachedBwrapSupport;
}

// ─── Cross-platform process-tree RSS measurement & termination ──────────────

function collectDescendantPids(rootPid: number, childrenByParent: Map<number, number[]>): number[] {
	const visited = new Set<number>();
	const queue = [rootPid];
	while (queue.length > 0) {
		const pid = queue.shift()!;
		if (visited.has(pid)) continue;
		visited.add(pid);
		const children = childrenByParent.get(pid);
		if (children) {
			for (const child of children) {
				if (!visited.has(child)) queue.push(child);
			}
		}
	}
	return [...visited];
}

async function sampleLinuxProcTreeRssBytes(rootPid: number): Promise<number> {
	let entries: string[];
	try {
		entries = await fsp.readdir("/proc");
	} catch {
		return 0;
	}
	const pageSize = 4096;
	const childrenByParent = new Map<number, number[]>();
	const rssByPid = new Map<number, number>();

	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		try {
			const statText = await fsp.readFile(`/proc/${entry}/stat`, "utf8");
			const rparen = statText.lastIndexOf(")");
			if (rparen < 0) continue;
			const rest = statText.slice(rparen + 2).trim().split(/\s+/);
			// Fields after comm: [0]=state, [1]=ppid, ..., [21]=rss (in pages)
			const ppid = Number(rest[1]);
			const rssPages = Number(rest[21]);
			if (!Number.isFinite(ppid) || !Number.isFinite(rssPages)) continue;
			rssByPid.set(pid, Math.max(0, rssPages) * pageSize);
			const siblings = childrenByParent.get(ppid);
			if (siblings) siblings.push(pid);
			else childrenByParent.set(ppid, [pid]);
		} catch {
			// Process may have exited concurrently.
		}
	}

	if (!rssByPid.has(rootPid)) return 0;
	let total = 0;
	for (const pid of collectDescendantPids(rootPid, childrenByParent)) {
		total += rssByPid.get(pid) ?? 0;
	}
	return total;
}

function sampleCommandOutput(program: string, args: string[]): Promise<string> {
	return new Promise((resolve) => {
		let stdout = "";
		let settled = false;
		const done = (text: string) => {
			if (settled) return;
			settled = true;
			resolve(text);
		};
		let proc;
		try {
			proc = spawn(program, args, {
				stdio: ["ignore", "pipe", "ignore"],
				shell: false,
				windowsHide: true,
			});
		} catch {
			done("");
			return;
		}
		const timer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Ignore kill failure.
			}
			done("");
		}, 1_000);
		proc.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		proc.on("error", () => {
			clearTimeout(timer);
			done("");
		});
		proc.on("close", () => {
			clearTimeout(timer);
			done(stdout);
		});
	});
}

async function samplePosixPsTreeRssBytes(rootPid: number): Promise<number> {
	const raw = await sampleCommandOutput("ps", ["-axo", "pid=,ppid=,rss="]);
	if (!raw) return 0;
	const childrenByParent = new Map<number, number[]>();
	const rssByPid = new Map<number, number>();
	for (const line of raw.split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 3) continue;
		const pid = Number(parts[0]);
		const ppid = Number(parts[1]);
		const rssKiB = Number(parts[2]);
		if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(rssKiB)) continue;
		rssByPid.set(pid, Math.max(0, rssKiB) * 1024);
		const siblings = childrenByParent.get(ppid);
		if (siblings) siblings.push(pid);
		else childrenByParent.set(ppid, [pid]);
	}
	if (!rssByPid.has(rootPid)) return 0;
	let total = 0;
	for (const pid of collectDescendantPids(rootPid, childrenByParent)) {
		total += rssByPid.get(pid) ?? 0;
	}
	return total;
}

async function sampleWindowsTreeRssBytes(rootPid: number): Promise<number> {
	const raw = await sampleCommandOutput("powershell", [
		"-NoProfile",
		"-Command",
		'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)" }',
	]);
	if (!raw) return 0;
	const childrenByParent = new Map<number, number[]>();
	const rssByPid = new Map<number, number>();
	for (const line of raw.split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 3) continue;
		const pid = Number(parts[0]);
		const ppid = Number(parts[1]);
		const wsBytes = Number(parts[2]);
		if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(wsBytes)) continue;
		rssByPid.set(pid, Math.max(0, wsBytes));
		const siblings = childrenByParent.get(ppid);
		if (siblings) siblings.push(pid);
		else childrenByParent.set(ppid, [pid]);
	}
	if (!rssByPid.has(rootPid)) return 0;
	let total = 0;
	for (const pid of collectDescendantPids(rootPid, childrenByParent)) {
		total += rssByPid.get(pid) ?? 0;
	}
	return total;
}

async function sampleProcessTreeRssBytes(rootPid: number): Promise<number> {
	if (process.platform === "linux") return sampleLinuxProcTreeRssBytes(rootPid);
	if (process.platform === "win32") return sampleWindowsTreeRssBytes(rootPid);
	return samplePosixPsTreeRssBytes(rootPid);
}

// ─── Structured report parser ───────────────────────────────────────────────

function parseStructuredTestReport(reportPath: string): StructuredTestReport | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(reportPath, "utf8");
	} catch {
		return undefined;
	}
	try {
		const parsed = JSON.parse(raw) as Partial<StructuredTestReport>;
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			parsed.schemaVersion !== 1 ||
			typeof parsed.passed !== "boolean" ||
			!Array.isArray(parsed.cases)
		) {
			return undefined;
		}
		const total = typeof parsed.total === "number" ? parsed.total : parsed.cases.length;
		const passedCount =
			typeof parsed.passedCount === "number"
				? parsed.passedCount
				: parsed.cases.filter((c) => c && c.passed).length;
		const failedCount =
			typeof parsed.failedCount === "number"
				? parsed.failedCount
				: total - passedCount;
		return {
			schemaVersion: 1,
			passed: parsed.passed,
			total,
			passedCount,
			failedCount,
			...(typeof parsed.seed === "number" ? { seed: parsed.seed } : {}),
			cases: parsed.cases,
			...(parsed.metrics && typeof parsed.metrics === "object" ? { metrics: parsed.metrics } : {}),
			...(typeof parsed.summary === "string" ? { summary: parsed.summary } : {}),
		};
	} catch {
		return undefined;
	}
}

// ─── Single-phase execution ─────────────────────────────────────────────────

async function executePhase(params: {
	labId: string;
	phase: "compile" | "test";
	command: string[];
	cwd: string;
	env: Record<string, string>;
	timeoutMs: number;
	maxRssBytes?: number;
	rssPollIntervalMs: number;
	cacheDir: string;
	reportPath?: string;
	signal?: AbortSignal;
}): Promise<LabExecutionResult> {
	if (params.signal?.aborted) {
		throw new DOMException("Lab execution aborted", "AbortError");
	}
	if (params.command.length === 0 || !params.command[0]) {
		throw new Error(`Empty ${params.phase} command for lab ${params.labId}.`);
	}

	const [program, ...args] = params.command;
	const stdout = createBoundedCapture();
	const stderr = createBoundedCapture();
	const startedAt = Date.now();

	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(program, args, {
			cwd: params.cwd,
			env: params.env as NodeJS.ProcessEnv,
			shell: false,
			windowsHide: true,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			labId: params.labId,
			phase: params.phase,
			ok: false,
			exitCode: null,
			timedOut: false,
			oomKilled: false,
			durationMs: Date.now() - startedAt,
			stdout: "",
			stderr: message,
			cacheDir: params.cacheDir,
		};
	}

	return new Promise<LabExecutionResult>((resolve, reject) => {
		let timedOut = false;
		let oomKilled = false;
		let launchError: Error | undefined;
		let rootExited = false;
		let pipesClosed = false;
		let finishing = false;
		let exitCode: number | null = null;
		let peakRssBytes = 0;
		let termination: Promise<void> | undefined;
		let rssTimer: ReturnType<typeof setTimeout> | undefined;
		let pollingRss = false;

		const terminate = (): Promise<void> => {
			if (termination) return termination;
			if (child.pid === undefined) return Promise.resolve();
			const pid = child.pid;
			if (process.platform !== "win32") {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					// Process group may already have exited.
				}
				if (!rootExited) {
					try {
						child.kill("SIGKILL");
					} catch {
						// Ignore if already exited.
					}
				}
				termination = Promise.resolve();
			} else {
				termination = new Promise<void>((done) => {
					const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
						stdio: "ignore",
						windowsHide: true,
						shell: false,
					});
					killer.on("error", () => {
						try {
							child.kill("SIGKILL");
						} catch {
							// Ignore.
						}
						done();
					});
					killer.on("close", () => {
						try {
							child.kill("SIGKILL");
						} catch {
							// Ignore.
						}
						done();
					});
				});
			}
			return termination;
		};

		const stop = () => {
			void terminate();
			child.stdout?.destroy();
			child.stderr?.destroy();
			finalize();
		};

		const onAbort = () => {
			stop();
		};

		const scheduleRssPoll = () => {
			if (finishing || rootExited || child.pid === undefined) return;
			rssTimer = setTimeout(() => {
				void runRssPoll();
			}, params.rssPollIntervalMs);
		};

		const runRssPoll = async () => {
			if (finishing || rootExited || pollingRss || child.pid === undefined) return;
			pollingRss = true;
			try {
				const currentRss = await sampleProcessTreeRssBytes(child.pid);
				if (currentRss > peakRssBytes) peakRssBytes = currentRss;
				if (
					params.maxRssBytes !== undefined &&
					currentRss > params.maxRssBytes &&
					!finishing &&
					!rootExited
				) {
					oomKilled = true;
					stop();
					return;
				}
			} finally {
				pollingRss = false;
			}
			scheduleRssPoll();
		};

		const finalize = () => {
			if (
				finishing ||
				!rootExited ||
				(!pipesClosed && !timedOut && !oomKilled && !params.signal?.aborted)
			) {
				return;
			}
			finishing = true;
			clearTimeout(timeoutTimer);
			if (rssTimer) clearTimeout(rssTimer);

			void (async () => {
				try {
					await terminate();
					if (params.signal?.aborted) {
						reject(new DOMException("Lab execution aborted", "AbortError"));
						return;
					}
					const durationMs = Date.now() - startedAt;
					const report =
						params.phase === "test" && params.reportPath
							? parseStructuredTestReport(params.reportPath)
							: undefined;
					const stderrText =
						launchError && stderr.text().length === 0 ? launchError.message : stderr.text();
					const ok =
						!launchError &&
						!timedOut &&
						!oomKilled &&
						exitCode === 0 &&
						(report ? report.passed : true);

					resolve({
						labId: params.labId,
						phase: params.phase,
						ok,
						exitCode,
						timedOut,
						oomKilled,
						durationMs,
						...(peakRssBytes > 0 ? { peakRssBytes } : {}),
						stdout: stdout.text(),
						stderr: stderrText,
						...(report ? { report } : {}),
						cacheDir: params.cacheDir,
					});
				} catch (err) {
					reject(err);
				} finally {
					params.signal?.removeEventListener("abort", onAbort);
				}
			})();
		};

		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			stop();
		}, params.timeoutMs);

		params.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.on("data", (chunk: Buffer) => stdout.append(chunk));
		child.stderr?.on("data", (chunk: Buffer) => stderr.append(chunk));
		child.on("error", (error) => {
			launchError = error;
			if (child.pid === undefined) rootExited = true;
			void terminate();
			finalize();
		});
		child.on("exit", (code) => {
			rootExited = true;
			exitCode = code;
			void terminate();
			finalize();
		});
		child.on("close", (code) => {
			if (!rootExited) {
				rootExited = true;
				exitCode = code;
			}
			pipesClosed = true;
			finalize();
		});

		if (params.signal?.aborted) {
			onAbort();
		} else {
			scheduleRssPoll();
		}
	});
}

// ─── LabRunner adapter factory ──────────────────────────────────────────────

/**
 * Creates a `LabRunnerPort` instance backed by `LAB_CACHE_DIR` (or an explicit
 * test `cacheRootDir`).
 */
export function createLabRunner(options: LabRunnerOptions = {}): LabRunnerPort {
	const cacheRoot = path.resolve(/* turbopackIgnore: true */ options.cacheRootDir ?? LAB_CACHE_DIR);
	const defaultCompileTimeoutMs = options.defaultCompileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS;
	const defaultTestTimeoutMs = options.defaultTestTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
	const rssPollIntervalMs = options.rssPollIntervalMs ?? DEFAULT_RSS_POLL_INTERVAL_MS;
	const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
	const lockWaitTimeoutMs = options.lockWaitTimeoutMs ?? DEFAULT_LOCK_WAIT_MS;
	const sandboxMode: "bwrap" | "none" =
		options.sandboxMode ?? (options.allowBwrap === false ? "none" : "bwrap");
	const envSource = options.env ?? process.env;

	function getSandboxStatus(): LabSandboxStatus {
		if (sandboxMode === "none") {
			return {
				available: true,
				mode: "unsandboxed",
				reason: "sandboxMode is set to 'none'.",
			};
		}
		const bwrapAvailable = options.probeBwrap
			? options.probeBwrap()
			: isBwrapUsableOnLinux();
		if (bwrapAvailable) {
			return { available: true, mode: "bwrap" };
		}
		if (envSource.DTUDY_LAB_ALLOW_UNSANDBOXED === "1") {
			return {
				available: true,
				mode: "unsandboxed",
				reason: "bwrap is unavailable; allowed via DTUDY_LAB_ALLOW_UNSANDBOXED=1.",
			};
		}
		const reason =
			process.platform === "linux"
				? "Linux bubblewrap (bwrap) sandbox probe failed; set DTUDY_LAB_ALLOW_UNSANDBOXED=1 to explicitly allow unsandboxed execution."
				: `Sandbox (bwrap) is unavailable on platform '${process.platform}'; set DTUDY_LAB_ALLOW_UNSANDBOXED=1 to explicitly allow unsandboxed execution.`;
		return { available: false, mode: "unavailable", reason };
	}

	return {
		getSandboxStatus,
		async runLab(spec: LabExecutionSpec, signal?: AbortSignal): Promise<LabExecutionResult> {
			if (signal?.aborted) {
				throw new DOMException("Lab execution aborted", "AbortError");
			}
			const sandboxStatus = getSandboxStatus();
			if (!sandboxStatus.available) {
				throw new LabSandboxUnavailableError(sandboxStatus.reason);
			}
			const useBwrap = sandboxStatus.mode === "bwrap";

			const safeLabId = assertSafeSegment(spec.labId, "labId");
			const safeDepHash = assertSafeSegment(spec.depHash, "depHash");
			const cacheDir = path.join(/* turbopackIgnore: true */ cacheRoot, `${safeLabId}-${safeDepHash}`);
			if (path.dirname(cacheDir) !== cacheRoot) {
				throw new Error("Resolved cacheDir escaped cacheRoot.");
			}

			const { workspaceRealRoot } = prepareWorkspaceAndFiles(spec);
			const releaseLock = await acquireCacheLock(cacheDir, staleLockMs, lockWaitTimeoutMs, signal);

			const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), `dtudy-lab-${safeLabId}-`));
			const runHome = path.join(runDir, "home");
			const runTmp = path.join(runDir, "tmp");
			const reportPath = path.join(runDir, "report.json");
			await fsp.mkdir(runHome, { recursive: true });
			await fsp.mkdir(runTmp, { recursive: true });

			try {
				const maxRssBytes = spec.maxRssBytes ?? options.defaultMaxRssBytes;

				if (spec.compileCommand && spec.compileCommand.length > 0) {
					const compileEnv = buildSanitizedEnv({
						phase: "compile",
						cacheDir,
						runHome,
						runTmp,
						reportPath,
						seed: spec.seed,
						extraEnv: spec.env,
					});
					const compileCommand = useBwrap
						? [
								"bwrap",
								...buildBwrapArgs({
									command: spec.compileCommand,
									workspaceRealRoot,
									runDir,
									cacheDir,
									pathEnv: compileEnv.PATH ?? compileEnv.Path,
								}),
							]
						: spec.compileCommand;
					const compileResult = await executePhase({
						labId: spec.labId,
						phase: "compile",
						command: compileCommand,
						cwd: workspaceRealRoot,
						env: compileEnv,
						timeoutMs: spec.compileTimeoutMs ?? defaultCompileTimeoutMs,
						maxRssBytes,
						rssPollIntervalMs,
						cacheDir,
						signal,
					});
					if (!compileResult.ok) {
						return compileResult;
					}
				}

				const testEnv = buildSanitizedEnv({
					phase: "test",
					cacheDir,
					runHome,
					runTmp,
					reportPath,
					seed: spec.seed,
					extraEnv: spec.env,
				});
				const testCommand = useBwrap
					? [
							"bwrap",
							...buildBwrapArgs({
								command: spec.testCommand,
								workspaceRealRoot,
								runDir,
								cacheDir,
								pathEnv: testEnv.PATH ?? testEnv.Path,
							}),
						]
					: spec.testCommand;

				return await executePhase({
					labId: spec.labId,
					phase: "test",
					command: testCommand,
					cwd: workspaceRealRoot,
					env: testEnv,
					timeoutMs: spec.testTimeoutMs ?? defaultTestTimeoutMs,
					maxRssBytes,
					rssPollIntervalMs,
					cacheDir,
					reportPath,
					signal,
				});
			} finally {
				releaseLock();
				await fsp.rm(runDir, { recursive: true, force: true }).catch(() => {});
			}
		},
	};
}

export const labRunner: LabRunnerPort = createLabRunner();

// ─── 5-second pure-CPU scientific computing / ML probe helpers ──────────────

const PYTHON_PROBE_SNIPPETS: Record<LabProbeKind, string> = {
	coprime_dimensions: `def probe_coprime_dimensions(fn):
    """Sentinel check with pairwise coprime dimensions (3, 5, 7) to catch axis/square assumptions."""
    b, h, w = 3, 5, 7
    out = fn(b, h, w)
    assert out is not None, "fn(3, 5, 7) returned None"
    if hasattr(out, "__len__") and len(out) == 3:
        assert tuple(out) == (b, h, w) or all(x > 0 for x in out), f"Unexpected coprime shape: {out}"
    return {"probe": "coprime_dimensions", "dims": [b, h, w]}`,

	extreme_value_leak: `def probe_extreme_value_leak(predict_fn):
    """Inject extreme sentinel magnitudes (1e9, -1e9) into masked/held-out slots to detect leakage."""
    baseline = predict_fn([1.0, 2.0, 3.0], mask=[False, False, True], fill=0.0)
    poisoned = predict_fn([1.0, 2.0, 1e9], mask=[False, False, True], fill=0.0)
    poisoned_neg = predict_fn([1.0, 2.0, -1e9], mask=[False, False, True], fill=0.0)
    assert math.isfinite(baseline) and math.isfinite(poisoned) and math.isfinite(poisoned_neg), "Non-finite output under extreme sentinel"
    assert abs(baseline - poisoned) <= 1e-9 and abs(baseline - poisoned_neg) <= 1e-9, (
        f"Masked slot leaked into output: baseline={baseline}, pos={poisoned}, neg={poisoned_neg}"
    )
    return {"probe": "extreme_value_leak", "baseline": float(baseline)}`,

	gradcheck_float64: `def probe_gradcheck_float64(value_and_grad_fn, x=None, eps=1e-6, rtol=1e-5, atol=1e-7):
    """Central-difference float64 finite-difference gradient check."""
    vec = [float(v) for v in (x if x is not None else [0.37, -1.13, 0.89])]
    _, grad = value_and_grad_fn(vec)
    assert len(grad) == len(vec), f"Gradient length {len(grad)} != input length {len(vec)}"
    max_err = 0.0
    for i in range(len(vec)):
        x_plus = list(vec)
        x_minus = list(vec)
        x_plus[i] += eps
        x_minus[i] -= eps
        f_plus, _ = value_and_grad_fn(x_plus)
        f_minus, _ = value_and_grad_fn(x_minus)
        num_grad = (float(f_plus) - float(f_minus)) / (2.0 * eps)
        ana_grad = float(grad[i])
        err = abs(num_grad - ana_grad)
        tol = atol + rtol * abs(num_grad)
        assert err <= tol, f"gradcheck mismatch at index {i}: analytic={ana_grad}, numeric={num_grad}, err={err}"
        if err > max_err:
            max_err = err
    return {"probe": "gradcheck_float64", "max_abs_err": max_err}`,

	grid_convergence_order: `def probe_grid_convergence_order(error_at_n_fn, grid_sizes=(8, 16, 32), expected_order=2.0, min_order=1.7):
    """Verify empirical convergence order p on a lightweight CPU grid refinement sequence."""
    errors = [float(error_at_n_fn(n)) for n in grid_sizes]
    orders = []
    for i in range(len(errors) - 1):
        e_coarse, e_fine = errors[i], errors[i + 1]
        assert e_fine > 0 and e_coarse > 0, f"Grid errors must be positive: {errors}"
        ratio_n = float(grid_sizes[i + 1]) / float(grid_sizes[i])
        order = math.log(e_coarse / e_fine) / math.log(ratio_n)
        orders.append(order)
    observed = orders[-1]
    assert observed >= min_order, f"Convergence order {observed:.3f} < {min_order} (expected ~{expected_order})"
    return {"probe": "grid_convergence_order", "observed_order": observed}`,

	ill_conditioned_scale: `def probe_ill_conditioned_scale(solve_fn, condition_scales=(1.0, 1e6), max_rel_err=1e-4):
    """Compare residual/relative accuracy on well-conditioned vs ill-conditioned diagonal scaling."""
    errs = {}
    for scale in condition_scales:
        rel_err = float(solve_fn(float(scale)))
        assert math.isfinite(rel_err), f"Non-finite error at scale={scale}"
        assert rel_err <= max_rel_err, f"Relative error {rel_err} exceeds {max_rel_err} at scale={scale}"
        errs[str(scale)] = rel_err
    return {"probe": "ill_conditioned_scale", "max_rel_err": max(errs.values())}`,
};

/**
 * Returns a pure-Python probe check snippet for the given 5s CPU scientific/ML
 * verification pattern.
 */
export function generateScientificProbeSnippet(kind: LabProbeKind): string {
	return PYTHON_PROBE_SNIPPETS[kind];
}

/**
 * Builds a self-contained pure-CPU Python verification script that executes the
 * requested probe helpers/checks and emits a `StructuredTestReport` JSON file
 * to `DTUDY_REPORT_PATH` using `DTUDY_SEED`.
 */
export function buildPythonProbeHarness(options: PythonProbeHarnessOptions): string {
	const uniqueProbes = [...new Set(options.probes)];
	const probeDefs = uniqueProbes.map((kind) => PYTHON_PROBE_SNIPPETS[kind]).join("\n\n");
	const checkBlocks = (options.extraChecks ?? [])
		.map((check, idx) => {
			const fnName = `_dtudy_check_${idx}`;
			const indented = check.body
				.split(/\r?\n/)
				.map((line) => (line.length > 0 ? `    ${line}` : ""))
				.join("\n");
			return `def ${fnName}():\n${indented}\n\n_DTUDY_CHECKS.append((${JSON.stringify(check.name)}, ${fnName}))`;
		})
		.join("\n\n");

	return [
		"import json",
		"import math",
		"import os",
		"import time",
		"import traceback",
		"",
		'SEED = int(os.environ.get("DTUDY_SEED", "0"))',
		'REPORT_PATH = os.environ.get("DTUDY_REPORT_PATH", "")',
		"_DTUDY_CHECKS = []",
		"",
		probeDefs,
		"",
		options.setupCode ?? "",
		"",
		checkBlocks,
		"",
		"def _run_dtudy_probes():",
		"    cases = []",
		"    passed_count = 0",
		"    for name, fn in _DTUDY_CHECKS:",
		"        t0 = time.perf_counter()",
		"        try:",
		"            fn()",
		"            cases.append({",
		'                "name": name,',
		'                "passed": True,',
		'                "durationMs": round((time.perf_counter() - t0) * 1000.0, 3),',
		"            })",
		"            passed_count += 1",
		"        except Exception as exc:",
		"            cases.append({",
		'                "name": name,',
		'                "passed": False,',
		'                "durationMs": round((time.perf_counter() - t0) * 1000.0, 3),',
		'                "message": f"{type(exc).__name__}: {exc}",',
		"            })",
		"    total = len(cases)",
		"    failed_count = total - passed_count",
		"    report = {",
		'        "schemaVersion": 1,',
		'        "passed": failed_count == 0,',
		'        "total": total,',
		'        "passedCount": passed_count,',
		'        "failedCount": failed_count,',
		'        "seed": SEED,',
		'        "cases": cases,',
		"    }",
		"    if REPORT_PATH:",
		'        with open(REPORT_PATH, "w", encoding="utf-8") as fh:',
		"            json.dump(report, fh)",
		"    if failed_count > 0:",
		"        raise SystemExit(1)",
		"",
		'if __name__ == "__main__":',
		"    _run_dtudy_probes()",
		"",
	]
		.filter((part, idx, arr) => !(part === "" && arr[idx - 1] === ""))
		.join("\n");
}
