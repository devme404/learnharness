#!/usr/bin/env node
/**
 * Dtudy lightweight local CLI for Track B LocalProjectAdapter & Code Defense
 * (Cognitive Harness 2.0, §6.2).
 *
 * Directly runnable via `node bin/dtudy.ts <command>`. Depends only on Node.js
 * standard library, `config.ts`, `src/core/`, and `src/store/local-project.ts`
 * (zero Next.js or Electron runtime imports, zero HTTP port connections, and
 * zero perturbation writes into user project workspaces).
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_PROJECT_FILES } from "../config.ts";
import {
	assembleBoundedDefenseContext,
	extractIdentifierCandidates,
	filterDiffEntries,
	parseGitDiffW,
	scoreAndSelectHotspots,
	type SlicedDiffSymbol,
	type TestTelemetryRecord,
} from "../src/core/code-defense/index.ts";
import type {
	LocalProjectDiffSlice,
	LocalProjectSnapshot,
} from "../src/core/contracts/lab.ts";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";
import {
	createLocalProjectStore,
	writeInboxSnapshotAtomic,
} from "../src/store/local-project.ts";

const MAX_FAILURE_TRACE_BYTES = 8 * 1024;
const HOOK_MARKER_START = "# >>> dtudy-code-defense >>>";
const HOOK_MARKER_END = "# <<< dtudy-code-defense <<<";

interface StoredTelemetryRecord extends TestTelemetryRecord {
	consecutiveFailures: number;
	lastFailureAt?: string;
	lastPassAt?: string;
	consumedByCommitSha?: string;
}

export interface CliRunOptions {
	inboxDir?: string;
	registryFile?: string;
	snapshotsFile?: string;
	telemetryDir?: string;
	cliEntryPath?: string;
	dataDir?: string;
}

function resolvePaths(
	opts: CliRunOptions = {},
	flags: Record<string, string | boolean> = {},
) {
	const flagDataDir =
		typeof flags["data-dir"] === "string" && flags["data-dir"].trim()
			? flags["data-dir"].trim()
			: undefined;
	const rawDataDir = opts.dataDir?.trim() || flagDataDir;
	const explicitDataDir = rawDataDir ? path.resolve(rawDataDir) : undefined;
	const envDataDir = process.env.LH_DATA_DIR?.trim()
		? path.resolve(process.env.LH_DATA_DIR.trim())
		: undefined;

	if (explicitDataDir) {
		const localProjectsDir = path.join(explicitDataDir, "local-projects");
		return {
			inboxDir: opts.inboxDir ?? path.join(localProjectsDir, "inbox"),
			registryFile: opts.registryFile ?? path.join(localProjectsDir, "registry.json"),
			snapshotsFile: opts.snapshotsFile ?? path.join(localProjectsDir, "snapshots.jsonl"),
			telemetryDir: opts.telemetryDir ?? path.join(localProjectsDir, "telemetry"),
			hookDataDir: explicitDataDir,
		};
	}

	const inboxDir = opts.inboxDir ?? LOCAL_PROJECT_FILES.inboxDir;
	const registryFile = opts.registryFile ?? LOCAL_PROJECT_FILES.registry;
	const snapshotsFile = opts.snapshotsFile ?? LOCAL_PROJECT_FILES.snapshots;
	const telemetryDir =
		opts.telemetryDir ??
		path.join(path.dirname(snapshotsFile), "telemetry");
	return { inboxDir, registryFile, snapshotsFile, telemetryDir, hookDataDir: envDataDir };
}

function resolveRepoPath(
	flags: Record<string, string | boolean>,
	positionals: string[],
): string {
	const flagRepo =
		typeof flags.repo === "string" && flags.repo.trim()
			? flags.repo.trim()
			: undefined;
	const posRepo = positionals[0]?.trim() ? positionals[0].trim() : undefined;
	return path.resolve(flagRepo ?? posRepo ?? process.cwd());
}

function runGit(repoPath: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync("git", args, {
			cwd: repoPath,
			encoding: "utf-8",
			maxBuffer: 10 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, stdout, stderr: "" };
	} catch (err) {
		const e = err as { stdout?: string | Buffer; stderr?: string | Buffer };
		return {
			ok: false,
			stdout: typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf-8") ?? "",
			stderr: typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf-8") ?? "",
		};
	}
}

function resolveProjectId(repoPath: string, registryFile: string, snapshotsFile: string, inboxDir: string): string {
	const resolved = path.resolve(repoPath);
	const store = createLocalProjectStore({
		registry: registryFile,
		snapshots: snapshotsFile,
		inboxDir,
	});
	const existing = store
		.readRegistry()
		.find((entry) => path.resolve(entry.repoPath) === resolved);
	if (existing) return existing.projectId;
	const digest = createHash("sha256").update(resolved).digest("hex").slice(0, 12);
	return `proj_${digest}`;
}

export function truncateUtf8Tail(text: string, maxBytes: number = MAX_FAILURE_TRACE_BYTES): string {
	const buf = Buffer.from(text, "utf-8");
	if (buf.byteLength <= maxBytes) return text;
	let start = buf.byteLength - maxBytes;
	while (start < buf.byteLength && (buf[start]! & 0b1100_0000) === 0b1000_0000) {
		start += 1;
	}
	return buf.subarray(start).toString("utf-8");
}

function readTelemetry(telemetryFile: string): StoredTelemetryRecord | null {
	try {
		const raw = fs.readFileSync(telemetryFile, "utf-8");
		const parsed = JSON.parse(raw) as StoredTelemetryRecord;
		if (parsed && typeof parsed === "object" && typeof parsed.attemptsBeforePass === "number") {
			return parsed;
		}
		return null;
	} catch {
		return null;
	}
}

function writeTelemetry(telemetryFile: string, record: StoredTelemetryRecord): void {
	fs.mkdirSync(path.dirname(telemetryFile), { recursive: true });
	writeFileAtomicSync(telemetryFile, `${JSON.stringify(record, null, "\t")}\n`);
}

function detectSanitizerOutput(text: string): boolean {
	return /\b(AddressSanitizer|ThreadSanitizer|UndefinedBehaviorSanitizer|MemorySanitizer|LeakSanitizer|ASan|TSan|UBSan|MSan|data race|use-after-free|heap-buffer-overflow|SIGSEGV|panic)\b/i.test(
		text,
	);
}

function collectGrepSignatures(
	repoPath: string,
	slices: ReadonlyArray<SlicedDiffSymbol>,
	maxSignatures = 6,
): string[] {
	const candidates = extractIdentifierCandidates(
		slices.map((s) => s.diffText).join("\n"),
		8,
	);
	if (candidates.length === 0) return [];

	const signatures: string[] = [];
	const seen = new Set<string>();
	const changedFiles = new Set(slices.map((s) => s.filePath));

	for (const ident of candidates) {
		if (signatures.length >= maxSignatures) break;
		const res = runGit(repoPath, ["grep", "-n", "-F", "-m", "2", "--", ident]);
		if (!res.ok || !res.stdout) continue;
		for (const rawLine of res.stdout.split(/\r?\n/)) {
			const trimmed = rawLine.trim();
			if (!trimmed) continue;
			const firstColon = trimmed.indexOf(":");
			const filePart = firstColon > 0 ? trimmed.slice(0, firstColon) : "";
			if (changedFiles.has(filePart) && signatures.length > 0) continue;
			const singleLine = trimmed.slice(0, 140);
			if (!seen.has(singleLine)) {
				seen.add(singleLine);
				signatures.push(singleLine);
				if (signatures.length >= maxSignatures) break;
			}
		}
	}
	return signatures;
}

function buildBoundedDiffSlices(
	selectedSlices: ReadonlyArray<{ slice: SlicedDiffSymbol; score: number }>,
	grepSignatures: ReadonlyArray<string>,
): LocalProjectDiffSlice[] {
	const bounded = assembleBoundedDefenseContext(
		selectedSlices.map((item) => ({
			filePath: item.slice.filePath,
			symbolName: item.slice.symbolName,
			diffText: item.slice.diffText,
		})),
		grepSignatures,
		60,
	);

	// Distribute bounded lines across selected slices so snapshot.diffSlices stays <= 60 lines total.
	let remainingBudget = 60;
	const out: LocalProjectDiffSlice[] = [];
	for (const item of selectedSlices) {
		if (remainingBudget <= 0) break;
		const lines = item.slice.diffText ? item.slice.diffText.split(/\r?\n/) : [];
		const allowed = Math.max(1, Math.min(lines.length, remainingBudget));
		const diffText = lines.slice(0, allowed).join("\n");
		remainingBudget -= allowed;
		out.push({
			filePath: item.slice.filePath,
			hunkHeader: item.slice.hunkHeader || item.slice.symbolName,
			diffText,
			addedLines: item.slice.addedLines,
			removedLines: item.slice.removedLines,
			suspicionScore: item.score,
		});
	}

	if (grepSignatures.length > 0 && remainingBudget >= 2 && out[0]) {
		const sigBlock = bounded.contextText
			.split(/\r?\n/)
			.filter((l) => !l.startsWith("// [") && grepSignatures.includes(l));
		if (sigBlock.length > 0) {
			const extra = sigBlock.slice(0, remainingBudget).join("\n");
			out[0] = {
				...out[0],
				diffText: `${out[0].diffText}\n// grep signatures\n${extra}`.trim(),
			};
		}
	}

	return out;
}

function parseFlagArgs(argv: string[]): {
	flags: Record<string, string | boolean>;
	positionals: string[];
	commandArgs: string[];
} {
	const dashDash = argv.indexOf("--");
	const flagTokens = dashDash >= 0 ? argv.slice(0, dashDash) : argv;
	const commandArgs = dashDash >= 0 ? argv.slice(dashDash + 1) : [];
	const flags: Record<string, string | boolean> = {};
	const positionals: string[] = [];

	for (let i = 0; i < flagTokens.length; i++) {
		const tok = flagTokens[i] ?? "";
		if (!tok.startsWith("--")) {
			positionals.push(tok);
			continue;
		}
		const eqIdx = tok.indexOf("=");
		if (eqIdx > 2) {
			flags[tok.slice(2, eqIdx)] = tok.slice(eqIdx + 1);
			continue;
		}
		const key = tok.slice(2);
		const next = flagTokens[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			flags[key] = next;
			i += 1;
		} else {
			flags[key] = true;
		}
	}

	return { flags, positionals, commandArgs };
}

/**
 * `dtudy capture [--repo <path> | <path>] [--data-dir <dir>] -- <cmd...>`
 * Transparently executes the user's test command, records exit code, failure
 * trace truncated to 8 KiB, and consecutive failure count `attemptsBeforePass`.
 */
export async function runCaptureCommand(
	argv: string[],
	opts: CliRunOptions = {},
): Promise<number> {
	const { flags, positionals, commandArgs } = parseFlagArgs(argv);
	if (commandArgs.length === 0) {
		process.stderr.write("Usage: dtudy capture [--repo <path> | <path>] [--data-dir <dir>] -- <cmd...>\n");
		return 2;
	}
	const repoPath = resolveRepoPath(flags, positionals);
	const paths = resolvePaths(opts, flags);
	const projectId = resolveProjectId(
		repoPath,
		paths.registryFile,
		paths.snapshotsFile,
		paths.inboxDir,
	);
	const telemetryFile = path.join(paths.telemetryDir, `${projectId}.json`);
	const previous = readTelemetry(telemetryFile);

	const [cmdBin, ...cmdRest] = commandArgs;
	const exitCode = await new Promise<number>((resolve) => {
		const chunks: Buffer[] = [];
		const child = spawn(cmdBin!, cmdRest, {
			cwd: repoPath,
			stdio: ["inherit", "pipe", "pipe"],
			shell: process.platform === "win32",
		});

		child.stdout?.on("data", (chunk: Buffer) => {
			process.stdout.write(chunk);
			chunks.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			process.stderr.write(chunk);
			chunks.push(chunk);
		});
		child.on("error", (err) => {
			const msg = `${err instanceof Error ? err.message : String(err)}\n`;
			process.stderr.write(msg);
			chunks.push(Buffer.from(msg, "utf-8"));
			resolve(1);
		});
		child.on("close", (code) => {
			const combined = Buffer.concat(chunks).toString("utf-8");
			const now = new Date().toISOString();
			const numericCode = typeof code === "number" ? code : 1;
			const cmdString = commandArgs.join(" ");

			if (numericCode === 0) {
				const attemptsBeforePass = previous?.consecutiveFailures ?? 0;
				const nextRecord: StoredTelemetryRecord = {
					projectId,
					command: cmdString,
					exitCode: 0,
					passed: true,
					attemptsBeforePass,
					consecutiveFailures: 0,
					...(attemptsBeforePass > 0 && previous?.lastFailureExcerpt
						? { lastFailureExcerpt: previous.lastFailureExcerpt }
						: {}),
					...(attemptsBeforePass > 0 && previous?.sanitizerDetected
						? { sanitizerDetected: previous.sanitizerDetected }
						: {}),
					...(previous?.lastFailureAt ? { lastFailureAt: previous.lastFailureAt } : {}),
					lastPassAt: now,
					updatedAt: now,
				};
				writeTelemetry(telemetryFile, nextRecord);
			} else {
				const excerpt = truncateUtf8Tail(combined, MAX_FAILURE_TRACE_BYTES);
				const nextFailures = (previous?.consecutiveFailures ?? 0) + 1;
				const nextRecord: StoredTelemetryRecord = {
					projectId,
					command: cmdString,
					exitCode: numericCode,
					passed: false,
					attemptsBeforePass: nextFailures,
					consecutiveFailures: nextFailures,
					lastFailureExcerpt: excerpt,
					sanitizerDetected: detectSanitizerOutput(combined),
					lastFailureAt: now,
					updatedAt: now,
				};
				writeTelemetry(telemetryFile, nextRecord);
			}

			resolve(numericCode);
		});
	});

	return exitCode;
}

/**
 * `dtudy post-commit [--repo <path>] [--base <sha>] [--head <sha>]`
 * Quietly slices `git diff -W --unified=3` + `git grep` signatures, applies
 * four-stage filtering, and atomically drops a snapshot into `inbox/`.
 */
export function runPostCommitCommand(
	argv: string[],
	opts: CliRunOptions = {},
): number {
	const { flags, positionals } = parseFlagArgs(argv);
	const repoPath = resolveRepoPath(flags, positionals);
	const headRef = typeof flags.head === "string" ? flags.head : "HEAD";
	const headRes = runGit(repoPath, ["rev-parse", headRef]);
	if (!headRes.ok) return 0;
	const commitSha = headRes.stdout.trim();

	const msgRes = runGit(repoPath, ["log", "-1", "--pretty=%B", commitSha]);
	const commitMessage = msgRes.ok ? msgRes.stdout : "";
	if (/\[skip-defense\]/i.test(commitMessage)) return 0;

	const branchRes = runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const branch = branchRes.ok ? branchRes.stdout.trim() : undefined;

	let rawDiff = "";
	if (typeof flags.base === "string") {
		const diffRes = runGit(repoPath, ["diff", "-W", "--unified=3", flags.base, commitSha]);
		rawDiff = diffRes.ok ? diffRes.stdout : "";
	} else {
		const parentCheck = runGit(repoPath, ["rev-parse", "--verify", `${commitSha}^`]);
		if (parentCheck.ok) {
			const diffRes = runGit(repoPath, ["diff", "-W", "--unified=3", `${commitSha}^`, commitSha]);
			rawDiff = diffRes.ok ? diffRes.stdout : "";
		} else {
			const showRes = runGit(repoPath, ["show", "--format=", "-W", "--unified=3", commitSha]);
			rawDiff = showRes.ok ? showRes.stdout : "";
		}
	}

	if (!rawDiff.trim()) return 0;

	const slices = parseGitDiffW(rawDiff, 30);
	const filtered = filterDiffEntries(slices, { commitMessage });
	if (filtered.accepted.length === 0) return 0;

	const paths = resolvePaths(opts, flags);
	const projectId = resolveProjectId(
		repoPath,
		paths.registryFile,
		paths.snapshotsFile,
		paths.inboxDir,
	);
	const telemetryFile = path.join(paths.telemetryDir, `${projectId}.json`);
	const telemetry = readTelemetry(telemetryFile);
	const activeTelemetry =
		telemetry && telemetry.consumedByCommitSha !== commitSha ? telemetry : null;

	const scored = scoreAndSelectHotspots(filtered.accepted, activeTelemetry, []);
	const selectedForContext = scored.selected.map((c) => ({
		slice: c.entry,
		score: c.score,
	}));
	const grepSignatures = collectGrepSignatures(
		repoPath,
		selectedForContext.map((s) => s.slice),
	);
	const diffSlices = buildBoundedDiffSlices(selectedForContext, grepSignatures);

	const snapshot: LocalProjectSnapshot = {
		snapshotId: `snap_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
		projectId,
		capturedAt: new Date().toISOString(),
		source: "post_commit",
		commitSha,
		...(branch ? { branch } : {}),
		...(activeTelemetry?.command ? { command: activeTelemetry.command } : {}),
		...(activeTelemetry ? { exitCode: activeTelemetry.exitCode } : {}),
		...(activeTelemetry?.lastFailureExcerpt
			? { stderrExcerpt: truncateUtf8Tail(activeTelemetry.lastFailureExcerpt, MAX_FAILURE_TRACE_BYTES) }
			: {}),
		diffSlices,
	};

	writeInboxSnapshotAtomic(snapshot, paths.inboxDir);

	if (activeTelemetry) {
		writeTelemetry(telemetryFile, {
			...activeTelemetry,
			consumedByCommitSha: commitSha,
			attemptsBeforePass: 0,
			consecutiveFailures: 0,
		});
	}

	return 0;
}

/**
 * `dtudy hook-install [--repo <path>]`
 * Safely and idempotently appends a silent background `post-commit` trigger
 * inside `.git/hooks/post-commit`, preserving existing hook contents.
 */
export function runHookInstallCommand(
	argv: string[],
	opts: CliRunOptions = {},
): number {
	const { flags, positionals } = parseFlagArgs(argv);
	const repoPath = resolveRepoPath(flags, positionals);
	const paths = resolvePaths(opts, flags);
	const gitDirRes = runGit(repoPath, ["rev-parse", "--git-dir"]);
	const gitDir = gitDirRes.ok
		? path.resolve(repoPath, gitDirRes.stdout.trim())
		: path.join(repoPath, ".git");
	if (!fs.existsSync(gitDir)) {
		process.stderr.write(`Not a git repository: ${repoPath}\n`);
		return 1;
	}

	const hooksDir = path.join(gitDir, "hooks");
	fs.mkdirSync(hooksDir, { recursive: true });
	const hookPath = path.join(hooksDir, "post-commit");

	const cliEntry = opts.cliEntryPath ?? fileURLToPath(import.meta.url);
	const quotedCli = JSON.stringify(cliEntry);
	const quotedRepo = JSON.stringify(repoPath);
	const dataDirFlag = paths.hookDataDir ? ` --data-dir ${JSON.stringify(paths.hookDataDir)}` : "";
	const block = [
		HOOK_MARKER_START,
		`(node ${quotedCli} post-commit --repo ${quotedRepo}${dataDirFlag} >/dev/null 2>&1 &)`,
		HOOK_MARKER_END,
	].join("\n");

	let existing = "";
	try {
		existing = fs.readFileSync(hookPath, "utf-8");
	} catch {
		existing = "";
	}

	let nextContent: string;
	const startIdx = existing.indexOf(HOOK_MARKER_START);
	const endIdx = existing.indexOf(HOOK_MARKER_END);

	if (startIdx >= 0 && endIdx > startIdx) {
		const before = existing.slice(0, startIdx);
		const after = existing.slice(endIdx + HOOK_MARKER_END.length);
		nextContent = `${before}${block}${after}`;
	} else if (existing.trim().length > 0) {
		const separator = existing.endsWith("\n") ? "\n" : "\n\n";
		nextContent = `${existing}${separator}${block}\n`;
	} else {
		nextContent = `#!/usr/bin/env sh\n\n${block}\n`;
	}

	writeFileAtomicSync(hookPath, nextContent, { mode: 0o755 });
	if (process.platform !== "win32") {
		try {
			fs.chmodSync(hookPath, 0o755);
		} catch {
			// Best effort on filesystems without POSIX modes
		}
	}

	process.stdout.write(`Installed dtudy post-commit hook at ${hookPath}\n`);
	return 0;
}

/**
 * `dtudy defend [--repo <path>]`
 * Actively collects the working tree diff (or latest commit if clean) and
 * delivers a high-priority Code Defense snapshot to `inbox/`.
 */
export function runDefendCommand(
	argv: string[],
	opts: CliRunOptions = {},
): number {
	const { flags, positionals } = parseFlagArgs(argv);
	const repoPath = resolveRepoPath(flags, positionals);
	const paths = resolvePaths(opts, flags);
	const projectId = resolveProjectId(
		repoPath,
		paths.registryFile,
		paths.snapshotsFile,
		paths.inboxDir,
	);

	const branchRes = runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const branch = branchRes.ok ? branchRes.stdout.trim() : undefined;
	const headRes = runGit(repoPath, ["rev-parse", "HEAD"]);
	const commitSha = headRes.ok ? headRes.stdout.trim() : undefined;

	const workingDiff = runGit(repoPath, ["diff", "-W", "--unified=3", "HEAD"]);
	let rawDiff = workingDiff.ok ? workingDiff.stdout : "";
	if (!rawDiff.trim()) {
		const stagedDiff = runGit(repoPath, ["diff", "-W", "--cached", "--unified=3"]);
		rawDiff = stagedDiff.ok ? stagedDiff.stdout : "";
	}
	if (!rawDiff.trim() && commitSha) {
		const parentCheck = runGit(repoPath, ["rev-parse", "--verify", `${commitSha}^`]);
		if (parentCheck.ok) {
			const commitDiff = runGit(repoPath, ["diff", "-W", "--unified=3", `${commitSha}^`, commitSha]);
			rawDiff = commitDiff.ok ? commitDiff.stdout : "";
		} else {
			const showDiff = runGit(repoPath, ["show", "--format=", "-W", "--unified=3", commitSha]);
			rawDiff = showDiff.ok ? showDiff.stdout : "";
		}
	}

	if (!rawDiff.trim()) {
		process.stdout.write("No code changes found to defend.\n");
		return 0;
	}

	const slices = parseGitDiffW(rawDiff, 30);
	let filtered = filterDiffEntries(slices);
	if (filtered.accepted.length === 0) {
		filtered = filterDiffEntries(slices, { minEffectiveChangedLines: 1 });
	}
	if (filtered.accepted.length === 0) {
		process.stdout.write("No eligible non-doc/non-whitespace code changes found to defend.\n");
		return 0;
	}

	const telemetryFile = path.join(paths.telemetryDir, `${projectId}.json`);
	const telemetry = readTelemetry(telemetryFile);
	const scored = scoreAndSelectHotspots(filtered.accepted, telemetry, []);
	const selectedForContext = scored.selected.map((c) => ({
		slice: c.entry,
		score: c.score,
	}));
	const grepSignatures = collectGrepSignatures(
		repoPath,
		selectedForContext.map((s) => s.slice),
	);
	const diffSlices = buildBoundedDiffSlices(selectedForContext, grepSignatures);

	const snapshot: LocalProjectSnapshot = {
		snapshotId: `snap_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
		projectId,
		capturedAt: new Date().toISOString(),
		source: "manual",
		...(commitSha ? { commitSha } : {}),
		...(branch ? { branch } : {}),
		...(telemetry?.command ? { command: telemetry.command } : {}),
		...(telemetry ? { exitCode: telemetry.exitCode } : {}),
		...(telemetry?.lastFailureExcerpt
			? { stderrExcerpt: truncateUtf8Tail(telemetry.lastFailureExcerpt, MAX_FAILURE_TRACE_BYTES) }
			: {}),
		diffSlices,
	};

	const deliveredPath = writeInboxSnapshotAtomic(snapshot, paths.inboxDir);
	const symbolSummary = scored.selected.map((s) => s.symbolName).join(", ");
	process.stdout.write(
		`Queued Code Defense snapshot ${snapshot.snapshotId} (${symbolSummary}; mode=${scored.questionMode ?? "counterfactual_mutation"}) -> ${deliveredPath}\n`,
	);
	return 0;
}

export async function runCli(argv: string[], opts: CliRunOptions = {}): Promise<number> {
	const [subcommand, ...rest] = argv;
	switch (subcommand) {
		case "capture":
			return runCaptureCommand(rest, opts);
		case "post-commit":
			return runPostCommitCommand(rest, opts);
		case "hook-install":
			return runHookInstallCommand(rest, opts);
		case "defend":
			return runDefendCommand(rest, opts);
		default:
			process.stdout.write(
				"Usage: dtudy <capture|post-commit|hook-install|defend> [--repo <path> | <path>] [--data-dir <dir>] ...\n",
			);
			return subcommand ? 2 : 0;
	}
}

function isCliEntrypoint(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
	}
}

if (isCliEntrypoint()) {
	const exitCode = await runCli(process.argv.slice(2));
	process.exitCode = exitCode;
}
