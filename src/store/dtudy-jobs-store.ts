/**
 * Dtudy job-store extension (thin seam): bounded version-validated reuse of
 * unchanged job files, one-scan global listing for activity/recovery, and
 * write/delete invalidation around the upstream fs adapter.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import type { JobStore } from "../core/ports.ts";
import type { CreateJobInit, JobPatch } from "../core/ports.ts";
import type { JobRecord } from "../core/contracts.ts";
import { BoundedFileRecordCache, cloneCachedRecord, fileVersionFromStat } from "./bounded-file-cache.ts";

const JOBS_DIR = path.join(/* turbopackIgnore: true */ PATHS.data, "jobs");

const jobRecordCache = new BoundedFileRecordCache<JobRecord>({
	maxEntries: 512,
	maxBytes: 32 * 1024 * 1024,
});

function jobFile(id: string): string {
	if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid job id: ${id}`);
	return path.join(/* turbopackIgnore: true */ JOBS_DIR, `${id}.json`);
}

function invalidateJobCache(id: string): void {
	try {
		jobRecordCache.delete(jobFile(id));
	} catch {
		/* invalid ids never entered the cache */
	}
}

function newestFirst(jobs: JobRecord[]): JobRecord[] {
	return jobs.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
}

export function decorateJobStore<T extends JobStore>(base: T): JobStore & { listAllJobs(): JobRecord[] } {
	const getJob = (id: string): JobRecord | null => {
		let file: string | undefined;
		try {
			file = jobFile(id);
			const stat = fs.statSync(/* turbopackIgnore: true */ file, { bigint: true });
			if (!stat.isFile()) {
				jobRecordCache.delete(file);
				return null;
			}
			const version = fileVersionFromStat(stat);
			const cached = jobRecordCache.get(file, version);
			if (cached !== undefined) return cloneCachedRecord(cached);
			const parsed = base.getJob(id);
			if (parsed !== null && typeof parsed === "object") {
				jobRecordCache.set(file, version, parsed, Number(stat.size));
				return cloneCachedRecord(parsed);
			}
			jobRecordCache.delete(file);
			return parsed;
		} catch {
			if (file) jobRecordCache.delete(file);
			return null;
		}
	};

	const readJobRecords = (): JobRecord[] => {
		try {
			fs.mkdirSync(JOBS_DIR, { recursive: true });
			const files = fs
				.readdirSync(/* turbopackIgnore: true */ JOBS_DIR)
				.filter((f) => f.endsWith(".json"));
			jobRecordCache.prune(new Set(files.map((f) => path.join(/* turbopackIgnore: true */ JOBS_DIR, f))));
			return files
				.map((f) => getJob(f.slice(0, -5)))
				.filter((j): j is JobRecord => j !== null);
		} catch {
			return [];
		}
	};

	const listJobs = (chatId: string): JobRecord[] =>
		newestFirst(readJobRecords().filter((job) => job.chatId === chatId));

	const listAllJobs = (): JobRecord[] => newestFirst(readJobRecords());

	return {
		...base,
		getJob,
		createJob(init: CreateJobInit): JobRecord {
			const record = base.createJob(init);
			invalidateJobCache(record.id);
			return record;
		},
		updateJob(id: string, patch: JobPatch): JobRecord | null {
			invalidateJobCache(id);
			try {
				return base.updateJob(id, patch);
			} finally {
				invalidateJobCache(id);
			}
		},
		listJobs,
		listAllJobs,
		findJobByToolCallId(chatId: string, toolCallId: string): JobRecord | null {
			return listJobs(chatId).find((j) => j.toolCallId === toolCallId) ?? null;
		},
		deleteJobsForChat(chatId: string): number {
			const ids = listJobs(chatId).map((job) => job.id);
			for (const id of ids) invalidateJobCache(id);
			try {
				return base.deleteJobsForChat(chatId);
			} finally {
				for (const id of ids) invalidateJobCache(id);
			}
		},
	};
}
