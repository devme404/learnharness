/**
 * Local Projects overview & registration service (Cognitive Harness 2.0, Wave 6A).
 *
 * Provides read overview (registered repositories, newest snapshots, daily defense
 * summary, CLI setup hints) and safe directory-verified project registration without
 * writing any perturbation files into user project workspaces.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS, ROOT } from "../../config.ts";
import {
	formatCodeDefenseCliCommands,
	type CodeDefenseCliCommands,
	type LocalProjectRegistration,
	type LocalProjectSnapshot,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import { localProjectService, type DailyDefenseSummary } from "./local-project-service.ts";
import { stores, withLedgerWriteLock } from "./stores.ts";

export class LocalProjectAdminError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(message: string, status = 400, code = "bad_request") {
		super(message);
		this.name = "LocalProjectAdminError";
		this.status = status;
		this.code = code;
	}
}

export interface LocalProjectsOverview {
	projects: LocalProjectRegistration[];
	snapshots: LocalProjectSnapshot[];
	dailySummary: DailyDefenseSummary;
	cliCommands: CodeDefenseCliCommands;
	dataDir?: string;
}

export interface RegisterLocalProjectInput {
	repoPath: string;
	name?: string;
	courseId?: string;
}

export interface RegisterLocalProjectResult {
	ok: true;
	project: LocalProjectRegistration;
}

/**
 * Flushes pending `inbox/` snapshots and returns the Local Projects overview
 * (registered projects, newest 50 snapshots, daily defense summary, CLI commands).
 */
export async function getLocalProjectsOverview(): Promise<LocalProjectsOverview> {
	await localProjectService.flushInbox();
	const projects = stores.localProjectStore.readRegistry();
	const snapshots = stores.localProjectStore
		.readSnapshots()
		.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt))
		.slice(0, 50);
	const dailySummary = await localProjectService.getDailyDefenseSummary({ flush: false });
	const defaultDataDir = path.join(/* turbopackIgnore: true */ ROOT, "data");
	const customDataDir = PATHS.data !== defaultDataDir ? PATHS.data : undefined;

	return {
		projects,
		snapshots,
		dailySummary,
		cliCommands: formatCodeDefenseCliCommands({ dataDir: customDataDir }),
		...(customDataDir ? { dataDir: customDataDir } : {}),
	};
}

/**
 * Verifies an existing local directory and registers/updates it in
 * `LocalProjectStore` under the ledger write lock without modifying the repo.
 */
export async function registerLocalProject(
	input: RegisterLocalProjectInput,
): Promise<RegisterLocalProjectResult> {
	const rawRepoPath = typeof input.repoPath === "string" ? input.repoPath.trim() : "";
	if (!rawRepoPath) {
		throw new LocalProjectAdminError("repoPath is required", 400, "missing_repo_path");
	}

	const resolved = path.resolve(/* turbopackIgnore: true */ rawRepoPath);
	let stat: fs.Stats;
	try {
		stat = fs.statSync(/* turbopackIgnore: true */ resolved);
	} catch {
		throw new LocalProjectAdminError(
			`Repository directory does not exist: ${resolved}`,
			404,
			"repo_path_not_found",
		);
	}
	if (!stat.isDirectory()) {
		throw new LocalProjectAdminError(
			`repoPath is not a directory: ${resolved}`,
			400,
			"repo_path_not_directory",
		);
	}

	const project = await withLedgerWriteLock(() => {
		const existingProjects = stores.localProjectStore.readRegistry();
		const existingIdx = existingProjects.findIndex(
			(entry) => path.resolve(/* turbopackIgnore: true */ entry.repoPath) === resolved,
		);
		const existing = existingIdx >= 0 ? existingProjects[existingIdx] : undefined;
		const projectId =
			existing?.projectId ??
			`proj_${createHash("sha256").update(resolved).digest("hex").slice(0, 12)}`;
		const name =
			(typeof input.name === "string" && input.name.trim()) ||
			existing?.name ||
			path.basename(/* turbopackIgnore: true */ resolved) ||
			projectId;
		const courseId =
			typeof input.courseId === "string" && input.courseId.trim()
				? input.courseId.trim()
				: existing?.courseId;

		const nextProject: LocalProjectRegistration = {
			projectId,
			name,
			repoPath: resolved,
			...(courseId ? { courseId } : {}),
			...(existing?.nodeIds ? { nodeIds: existing.nodeIds } : {}),
			registeredAt: existing?.registeredAt ?? new Date().toISOString(),
			...(existing?.lastSnapshotAt ? { lastSnapshotAt: existing.lastSnapshotAt } : {}),
		};

		const nextProjects =
			existingIdx >= 0
				? existingProjects.map((entry, idx) => (idx === existingIdx ? nextProject : entry))
				: [...existingProjects, nextProject];
		stores.localProjectStore.writeRegistry(nextProjects);
		return nextProject;
	});

	emit("code-defense-changed", { projectId: project.projectId });
	return { ok: true, project };
}
