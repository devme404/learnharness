/**
 * Diagnostic run persistence — one small JSON record under the mutable data
 * root. Stores bounded diagnostic runs, their batch/session links, the latest
 * mixed-practice session and the latest delayed-retest session per course.
 * Server-internal methods stay in the stored batch and are never sent in the
 * public overview.
 */

import * as fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import type { DiagnosticMethod } from "../core/diagnostic.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";

export type StoredDiagnosticBatchStatus =
	| "pending"
	| "in_progress"
	| "completed"
	| "skipped";

export interface StoredDiagnosticBatch {
	batchId: string;
	index: number;
	chapterIds: string[];
	nodeIds: string[];
	outlineOnlyChapterIds: string[];
	hiddenMethods: Record<string, DiagnosticMethod>;
	status: StoredDiagnosticBatchStatus;
	chatId?: string;
	startedAt?: string;
	completedAt?: string;
}

export interface StoredDiagnosticRun {
	runId: string;
	courseId: string;
	createdAt: string;
	updatedAt: string;
	batchSize: number;
	status: "active" | "completed";
	batches: StoredDiagnosticBatch[];
	currentBatchIndex: number;
	skippedNodeIds: string[];
	plannedNodeIds: string[];
	plannedChapterIds: string[];
}

export interface StoredDiagnosticSession {
	chatId: string;
	createdAt: string;
	nodeIds: string[];
	chapterIds: string[];
	hiddenMethods: Record<string, DiagnosticMethod>;
}

export interface StoredCourseDiagnosticState {
	runs: StoredDiagnosticRun[];
	activeRunId?: string;
	mixedSession?: StoredDiagnosticSession;
	delayedRetestSession?: StoredDiagnosticSession;
}

export interface DiagnosticStoreState {
	version: 1;
	courses: Record<string, StoredCourseDiagnosticState>;
}

export interface DiagnosticStore {
	read(): DiagnosticStoreState;
	write(state: DiagnosticStoreState): void;
}

export const DIAGNOSTIC_FILE = path.join(PATHS.data, "diagnostics.json");

function emptyState(): DiagnosticStoreState {
	return { version: 1, courses: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseState(raw: unknown): DiagnosticStoreState {
	if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.courses)) {
		throw new Error("Diagnostic record is not a valid version 1 record");
	}
	return raw as unknown as DiagnosticStoreState;
}

export function createDiagnosticStore(file: string = DIAGNOSTIC_FILE): DiagnosticStore {
	return {
		read(): DiagnosticStoreState {
			let text: string;
			try {
				text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf-8");
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
				throw err;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				throw new Error(`Diagnostic record is not valid JSON: ${file}`);
			}
			return parseState(parsed);
		},
		write(state: DiagnosticStoreState): void {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			writeFileAtomicSync(
				file,
				`${JSON.stringify({ version: 1, courses: state.courses }, null, "\t")}\n`,
			);
			removeLeftoverTemps(file);
		},
	};
}

export const diagnosticStore = createDiagnosticStore();
