/**
 * LocalProjectStore — persistence adapter for local IDE project registrations
 * (`registry.json`), append-only snapshot evidence (`snapshots.jsonl`), and the
 * crash-safe atomic `inbox/` delivery queue (Cognitive Harness 2.0, §6.2).
 *
 * Implements `LocalProjectStore` from `src/core/ports.ts` using paths centralized
 * in `config.ts` (`LOCAL_PROJECT_FILES`). Zero perturbation files are ever
 * written into user project workspaces.
 */

import fs from "node:fs";
import path from "node:path";
import { LOCAL_PROJECT_FILES } from "../../config.ts";
import type {
	LocalProjectDiffSlice,
	LocalProjectRegistration,
	LocalProjectSnapshot,
} from "../core/contracts/lab.ts";
import type { LocalProjectStore } from "../core/ports.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";

export interface LocalProjectStorePaths {
	registry: string;
	snapshots: string;
	inboxDir: string;
}

export interface DrainInboxResult {
	consumed: LocalProjectSnapshot[];
	skippedDuplicates: number;
	failedUnlinks: number;
	invalidFiles: number;
}

export interface LocalProjectStoreAdapter extends LocalProjectStore {
	writeInboxSnapshotAtomic(snapshot: LocalProjectSnapshot, inboxDir?: string): string;
	drainInboxSnapshots(inboxDir?: string): DrainInboxResult;
}

const VALID_SOURCES = new Set(["capture_cmd", "post_commit", "manual"]);

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isString(v: unknown): v is string {
	return typeof v === "string";
}

function isFiniteNumber(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v);
}

function isValidDiffSlice(v: unknown): v is LocalProjectDiffSlice {
	if (!isRecord(v)) return false;
	return (
		isString(v.filePath) &&
		isString(v.diffText) &&
		isFiniteNumber(v.addedLines) &&
		isFiniteNumber(v.removedLines)
	);
}

/** Validate that an unknown JSON value conforms to `LocalProjectRegistration`. */
export function isLocalProjectRegistration(v: unknown): v is LocalProjectRegistration {
	return (
		isRecord(v) &&
		isString(v.projectId) &&
		v.projectId.trim().length > 0 &&
		isString(v.name) &&
		isString(v.repoPath) &&
		v.repoPath.trim().length > 0 &&
		isString(v.registeredAt)
	);
}

/** Validate that an unknown JSON value conforms to `LocalProjectSnapshot`. */
export function isLocalProjectSnapshot(v: unknown): v is LocalProjectSnapshot {
	if (!isRecord(v)) return false;
	if (!isString(v.snapshotId) || v.snapshotId.trim().length === 0) return false;
	if (!isString(v.projectId) || v.projectId.trim().length === 0) return false;
	if (!isString(v.capturedAt) || v.capturedAt.trim().length === 0) return false;
	if (!isString(v.source) || !VALID_SOURCES.has(v.source)) return false;
	if (!Array.isArray(v.diffSlices)) return false;
	return v.diffSlices.every(isValidDiffSlice);
}

function isSafeInboxFileName(fileName: string): boolean {
	if (!fileName || fileName.startsWith(".") || fileName.includes(".tmp-")) return false;
	if (!fileName.endsWith(".json")) return false;
	return path.basename(fileName) === fileName && !fileName.includes("/") && !fileName.includes("\\");
}

function listValidInboxFileNames(inboxDir: string): string[] {
	let names: string[];
	try {
		names = fs.readdirSync(/* turbopackIgnore: true */ inboxDir);
	} catch {
		return [];
	}
	return names.filter(isSafeInboxFileName).sort();
}

function readJsonlSnapshots(file: string): LocalProjectSnapshot[] {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8");
	} catch {
		return [];
	}
	const out: LocalProjectSnapshot[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isLocalProjectSnapshot(parsed)) out.push(parsed);
		} catch {
			// Skip corrupt/truncated lines so one torn append never blocks replay.
		}
	}
	return out;
}

function sanitizeSnapshotIdForFile(snapshotId: string): string {
	const cleaned = snapshotId.replace(/[^A-Za-z0-9_-]/g, "_");
	return cleaned.length > 0 ? cleaned : "snapshot";
}

/**
 * Atomically write a snapshot into `inboxDir` as `<ts>-<snapshotId>.json`
 * via temp-file + fsync + rename (`writeFileAtomicSync`).
 */
export function writeInboxSnapshotAtomic(
	snapshot: LocalProjectSnapshot,
	inboxDir: string = LOCAL_PROJECT_FILES.inboxDir,
): string {
	if (!isLocalProjectSnapshot(snapshot)) {
		throw new Error("Invalid LocalProjectSnapshot payload");
	}
	fs.mkdirSync(/* turbopackIgnore: true */ inboxDir, { recursive: true });
	const parsedTs = Date.parse(snapshot.capturedAt);
	const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now();
	const safeId = sanitizeSnapshotIdForFile(snapshot.snapshotId);
	const fileName = `${String(ts).padStart(13, "0")}-${safeId}.json`;
	const targetPath = path.join(/* turbopackIgnore: true */ inboxDir, fileName);
	writeFileAtomicSync(targetPath, `${JSON.stringify(snapshot, null, "\t")}\n`);
	return targetPath;
}

/**
 * Creates a `LocalProjectStore` adapter bound to the given paths
 * (defaults to `LOCAL_PROJECT_FILES` from `config.ts`).
 */
export function createLocalProjectStore(
	paths: LocalProjectStorePaths = LOCAL_PROJECT_FILES,
): LocalProjectStoreAdapter {
	const knownSnapshotIds = new Set<string>();
	let preloaded = false;

	function ensureKnownSnapshotIdsLoaded(): void {
		if (preloaded) return;
		for (const snapshot of readJsonlSnapshots(paths.snapshots)) {
			knownSnapshotIds.add(snapshot.snapshotId);
		}
		preloaded = true;
	}

	function readInboxSnapshotFromDir(fileName: string, inboxDir: string): LocalProjectSnapshot | null {
		if (!isSafeInboxFileName(fileName)) return null;
		const fullPath = path.join(/* turbopackIgnore: true */ inboxDir, fileName);
		let raw: string;
		try {
			raw = fs.readFileSync(/* turbopackIgnore: true */ fullPath, "utf-8");
		} catch {
			return null;
		}
		try {
			const parsed: unknown = JSON.parse(raw);
			return isLocalProjectSnapshot(parsed) ? parsed : null;
		} catch {
			return null;
		}
	}

	function deleteInboxFileFromDir(fileName: string, inboxDir: string): boolean {
		if (!isSafeInboxFileName(fileName)) return false;
		const fullPath = path.join(/* turbopackIgnore: true */ inboxDir, fileName);
		try {
			fs.unlinkSync(/* turbopackIgnore: true */ fullPath);
			return true;
		} catch {
			return false;
		}
	}

	function appendSnapshot(snapshot: LocalProjectSnapshot): boolean {
		if (!isLocalProjectSnapshot(snapshot)) return false;
		ensureKnownSnapshotIdsLoaded();
		if (knownSnapshotIds.has(snapshot.snapshotId)) return false;
		knownSnapshotIds.add(snapshot.snapshotId);
		fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(paths.snapshots), { recursive: true });
		fs.appendFileSync(
			/* turbopackIgnore: true */ paths.snapshots,
			`${JSON.stringify(snapshot)}\n`,
			"utf-8",
		);
		return true;
	}

	return {
		readRegistry(): LocalProjectRegistration[] {
			let raw: string;
			try {
				raw = fs.readFileSync(/* turbopackIgnore: true */ paths.registry, "utf-8");
			} catch {
				return [];
			}
			try {
				const parsed: unknown = JSON.parse(raw);
				const list = Array.isArray(parsed)
					? parsed
					: isRecord(parsed) && Array.isArray(parsed.projects)
						? parsed.projects
						: [];
				return list.filter(isLocalProjectRegistration);
			} catch {
				return [];
			}
		},

		writeRegistry(projects: ReadonlyArray<LocalProjectRegistration>): void {
			const valid = projects.filter(isLocalProjectRegistration);
			fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(paths.registry), { recursive: true });
			writeFileAtomicSync(
				paths.registry,
				`${JSON.stringify({ projects: valid }, null, "\t")}\n`,
			);
			removeLeftoverTemps(paths.registry);
		},

		appendSnapshot,

		readSnapshots(projectId?: string): LocalProjectSnapshot[] {
			const all = readJsonlSnapshots(paths.snapshots);
			return projectId ? all.filter((s) => s.projectId === projectId) : all;
		},

		listInboxFiles(): string[] {
			return listValidInboxFileNames(paths.inboxDir);
		},

		readInboxSnapshot(fileName: string): LocalProjectSnapshot | null {
			return readInboxSnapshotFromDir(fileName, paths.inboxDir);
		},

		deleteInboxFile(fileName: string): boolean {
			return deleteInboxFileFromDir(fileName, paths.inboxDir);
		},

		writeInboxSnapshotAtomic(
			snapshot: LocalProjectSnapshot,
			inboxDir: string = paths.inboxDir,
		): string {
			return writeInboxSnapshotAtomic(snapshot, inboxDir);
		},

		/**
		 * Anti-Windows-lock inbox consumption order:
		 * 1) Ignore `.*` and `*.tmp-*`;
		 * 2) Read & validate JSON;
		 * 3) Append to `snapshots.jsonl` only if `snapshotId` is unseen in `knownSnapshotIds`;
		 * 4) Best-effort `unlinkSync` last — transient `EPERM`/`EBUSY` locks leave the file
		 *    for the next scan without data loss or duplicate recording.
		 */
		drainInboxSnapshots(inboxDir: string = paths.inboxDir): DrainInboxResult {
			const files = listValidInboxFileNames(inboxDir);
			const consumed: LocalProjectSnapshot[] = [];
			let skippedDuplicates = 0;
			let failedUnlinks = 0;
			let invalidFiles = 0;

			for (const fileName of files) {
				const snapshot = readInboxSnapshotFromDir(fileName, inboxDir);
				if (!snapshot) {
					invalidFiles += 1;
					continue;
				}
				const appended = appendSnapshot(snapshot);
				if (appended) {
					consumed.push(snapshot);
				} else {
					skippedDuplicates += 1;
				}
				if (!deleteInboxFileFromDir(fileName, inboxDir)) {
					failedUnlinks += 1;
				}
			}

			return {
				consumed,
				skippedDuplicates,
				failedUnlinks,
				invalidFiles,
			};
		},
	};
}

export const localProjectStore: LocalProjectStoreAdapter = createLocalProjectStore();
