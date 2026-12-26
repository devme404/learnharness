/**
 * Bounded maintenance-state schema, summary whitelist and file migration.
 *
 * This module is intentionally pure IO: it must never import config.ts,
 * stores.ts, settings or the maintenance scheduler. The standalone offline
 * migration CLI imports it to migrate one explicit maintenance-state file
 * without booting the app or loading user settings.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import type {
	LlamaEmbedConfig,
	LlamaEmbedMode,
} from "../store/llama-embed.ts";

export const MAINTENANCE_TASK_KINDS = [
	"llama_embed_batch",
	"consolidation_batch",
	"chapter_materialize",
	"drill_precompile",
	"reconcile_epistemic",
	"migrate_v1",
] as const;

export type MaintenanceTaskKind = (typeof MAINTENANCE_TASK_KINDS)[number];

export const MAINTENANCE_STATE_VERSION = 2 as const;
export const MAINTENANCE_SUMMARY_MAX_BYTES = 2048;
export const MAINTENANCE_ERROR_MAX_BYTES = 1024;

export interface MaintenanceConfig {
	nightWindowEnabled: boolean;
	startHour: number;
	endHour: number;
	llamaEmbed?: LlamaEmbedConfig;
}

export interface MaintenanceLastRunEntry {
	at: string;
	ok: boolean;
	summary?: Record<string, unknown>;
	error?: string;
}

export interface PersistedMaintenanceState {
	version: 2;
	config: MaintenanceConfig;
	lastRuns: Partial<Record<MaintenanceTaskKind, MaintenanceLastRunEntry>>;
	lastNightRunDate?: string;
}

export const DEFAULT_LLAMA_CONFIG: LlamaEmbedConfig = {
	mode: "auto",
	endpointUrl: "",
	serverBinaryPath: "",
	modelPath: "",
	extraArgs: ["-ngl", "all"],
};

export const DEFAULT_MAINTENANCE_CONFIG: MaintenanceConfig = {
	nightWindowEnabled: true,
	startHour: 0,
	endHour: 6,
};

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isKnownMaintenanceTaskKind(
	value: unknown,
): value is MaintenanceTaskKind {
	return (
		typeof value === "string" &&
		(MAINTENANCE_TASK_KINDS as readonly string[]).includes(value)
	);
}

export function isLlamaEmbedMode(v: unknown): v is LlamaEmbedMode {
	return v === "auto" || v === "managed" || v === "endpoint";
}

export function cloneLlamaConfig(cfg: LlamaEmbedConfig): LlamaEmbedConfig {
	return {
		mode: cfg.mode,
		endpointUrl: cfg.endpointUrl ?? "",
		serverBinaryPath: cfg.serverBinaryPath ?? "",
		modelPath: cfg.modelPath ?? "",
		extraArgs: [...(cfg.extraArgs ?? ["-ngl", "all"])],
		...(cfg.batchSize !== undefined ? { batchSize: cfg.batchSize } : {}),
	};
}

export function sanitizeLlamaConfig(
	raw: unknown,
	fallback: LlamaEmbedConfig = DEFAULT_LLAMA_CONFIG,
): LlamaEmbedConfig {
	if (!isRecord(raw)) return cloneLlamaConfig(fallback);
	const mode: LlamaEmbedMode = isLlamaEmbedMode(raw.mode)
		? raw.mode
		: fallback.mode;
	const endpointUrl =
		typeof raw.endpointUrl === "string"
			? raw.endpointUrl.trim()
			: (fallback.endpointUrl ?? "");
	const serverBinaryPath =
		typeof raw.serverBinaryPath === "string"
			? raw.serverBinaryPath.trim()
			: (fallback.serverBinaryPath ?? "");
	const modelPath =
		typeof raw.modelPath === "string"
			? raw.modelPath.trim()
			: (fallback.modelPath ?? "");
	const extraArgs = Array.isArray(raw.extraArgs)
		? raw.extraArgs.filter(
				(x): x is string => typeof x === "string" && x.trim().length > 0,
			)
		: [...(fallback.extraArgs ?? ["-ngl", "all"])];
	const batchSize =
		typeof raw.batchSize === "number" &&
		Number.isInteger(raw.batchSize) &&
		raw.batchSize >= 1 &&
		raw.batchSize <= 512
			? raw.batchSize
			: fallback.batchSize;

	return {
		mode,
		endpointUrl,
		serverBinaryPath,
		modelPath,
		extraArgs,
		...(batchSize !== undefined ? { batchSize } : {}),
	};
}

export function sanitizeConfig(
	raw: unknown,
	fallback: MaintenanceConfig,
): MaintenanceConfig {
	if (!isRecord(raw)) {
		return {
			nightWindowEnabled: fallback.nightWindowEnabled,
			startHour: fallback.startHour,
			endHour: fallback.endHour,
			...(fallback.llamaEmbed
				? { llamaEmbed: cloneLlamaConfig(fallback.llamaEmbed) }
				: {}),
		};
	}
	const nightWindowEnabled =
		typeof raw.nightWindowEnabled === "boolean"
			? raw.nightWindowEnabled
			: fallback.nightWindowEnabled;
	const startHour =
		typeof raw.startHour === "number" &&
		Number.isInteger(raw.startHour) &&
		raw.startHour >= 0 &&
		raw.startHour <= 23
			? raw.startHour
			: fallback.startHour;
	const endHour =
		typeof raw.endHour === "number" &&
		Number.isInteger(raw.endHour) &&
		raw.endHour >= 0 &&
		raw.endHour <= 24
			? raw.endHour
			: fallback.endHour;

	const hasLlama =
		raw.llamaEmbed !== undefined || fallback.llamaEmbed !== undefined;
	const llamaEmbed = hasLlama
		? sanitizeLlamaConfig(
				raw.llamaEmbed,
				fallback.llamaEmbed ?? DEFAULT_LLAMA_CONFIG,
			)
		: undefined;

	return {
		nightWindowEnabled,
		startHour,
		endHour,
		...(llamaEmbed ? { llamaEmbed } : {}),
	};
}

/** Truncate to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const suffix = "...";
	const suffixBytes = Buffer.byteLength(suffix, "utf8");
	if (maxBytes <= suffixBytes) {
		let out = "";
		let used = 0;
		for (const ch of text) {
			const bytes = Buffer.byteLength(ch, "utf8");
			if (used + bytes > maxBytes) break;
			out += ch;
			used += bytes;
		}
		return out;
	}
	const budget = maxBytes - suffixBytes;
	let out = "";
	let used = 0;
	for (const ch of text) {
		const bytes = Buffer.byteLength(ch, "utf8");
		if (used + bytes > budget) break;
		out += ch;
		used += bytes;
	}
	return `${out}${suffix}`;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function nonNegInt(value: unknown): number | undefined {
	return typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0
		? value
		: undefined;
}

function countFrom(
	raw: Record<string, unknown>,
	directKey: string,
	arrayKey: string,
): number | undefined {
	const direct = nonNegInt(raw[directKey]);
	if (direct !== undefined) return direct;
	const array = raw[arrayKey];
	return Array.isArray(array) ? array.length : undefined;
}

function booleanFrom(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function stringFrom(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function fitSummaryToBytes(
	summary: Record<string, unknown>,
	maxBytes: number,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...summary };
	for (const key of Object.keys(out)) {
		if (typeof out[key] === "string") {
			out[key] = truncateUtf8Bytes(out[key] as string, maxBytes);
		}
	}
	const bytes = () => Buffer.byteLength(JSON.stringify(out), "utf8");
	while (bytes() > maxBytes) {
		const key = Object.keys(out)
			.filter(
				(k) => typeof out[k] === "string" && (out[k] as string).length > 0,
			)
			.sort(
				(a, b) =>
					Buffer.byteLength(out[b] as string, "utf8") -
					Buffer.byteLength(out[a] as string, "utf8"),
			)[0];
		if (!key) return out;
		const value = out[key] as string;
		let low = 0;
		let high = Buffer.byteLength(value, "utf8");
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			const trial = { ...out, [key]: truncateUtf8Bytes(value, mid) };
			if (Buffer.byteLength(JSON.stringify(trial), "utf8") <= maxBytes) {
				low = mid;
			} else {
				high = mid - 1;
			}
		}
		out[key] = truncateUtf8Bytes(value, low);
		if (Buffer.byteLength(out[key] as string, "utf8") === Buffer.byteLength(value, "utf8")) {
			out[key] = "";
		}
	}
	return out;
}

/**
 * Fixed scalar summary whitelist per task. Accepts both a fresh task result and
 * an already-summarized value, so migration and repeated normalization are
 * idempotent. Arrays, nested objects and arbitrary extra fields never survive.
 */
export function summarizeMaintenanceResult(
	kind: MaintenanceTaskKind,
	raw: unknown,
): Record<string, unknown> {
	if (!isRecord(raw)) return {};
	const out: Record<string, unknown> = {};
	const set = (key: string, value: unknown): void => {
		if (value !== undefined) out[key] = value;
	};

	switch (kind) {
		case "llama_embed_batch": {
			set("model", stringFrom(raw.model));
			set("targetsFound", nonNegInt(raw.targetsFound));
			set("embeddedCount", nonNegInt(raw.embeddedCount));
			set("upsertedCount", nonNegInt(raw.upsertedCount));
			set("skippedReason", stringFrom(raw.skippedReason));
			set("disposed", booleanFrom(raw.disposed));
			break;
		}
		case "consolidation_batch": {
			set("sccCliqueCount", countFrom(raw, "sccCliqueCount", "cliques"));
			set(
				"crossCourseCandidateCount",
				countFrom(raw, "crossCourseCandidateCount", "crossCourseCandidates"),
			);
			set(
				"crossCourseCandidateDiscoverySkipped",
				booleanFrom(raw.crossCourseCandidateDiscoverySkipped),
			);
			set(
				"appliedCrossEdgeCount",
				countFrom(raw, "appliedCrossEdgeCount", "appliedCrossEdges"),
			);
			set(
				"appliedTombstoneCount",
				countFrom(raw, "appliedTombstoneCount", "appliedTombstones"),
			);
			set(
				"appliedEnrichedNodeCount",
				countFrom(raw, "appliedEnrichedNodeCount", "appliedEnrichedNodeIds"),
			);
			set(
				"rejectedProposalCount",
				countFrom(raw, "rejectedProposalCount", "rejectedProposals"),
			);
			set(
				"skippedLockedTombstoneCount",
				countFrom(
					raw,
					"skippedLockedTombstoneCount",
					"skippedLockedTombstones",
				),
			);
			const indexStatus = isRecord(raw.indexStatus) ? raw.indexStatus : raw;
			set(
				"indexReady",
				booleanFrom(raw.indexReady ?? indexStatus.ready),
			);
			set(
				"indexNodeCount",
				nonNegInt(raw.indexNodeCount ?? indexStatus.nodeCount),
			);
			set(
				"indexPassageCount",
				nonNegInt(raw.indexPassageCount ?? indexStatus.passageCount),
			);
			break;
		}
		case "chapter_materialize": {
			set("materialized", booleanFrom(raw.materialized));
			set("stale", booleanFrom(raw.stale));
			set("staleCode", stringFrom(raw.staleCode));
			set("staleReason", stringFrom(raw.staleReason));
			set("chapterId", stringFrom(raw.chapterId));
			set("status", stringFrom(raw.status));
			set("candidateHitCount", nonNegInt(raw.candidateHitCount));
			set("addedNodeCount", countFrom(raw, "addedNodeCount", "addedNodeIds"));
			set("linkedNodeCount", countFrom(raw, "linkedNodeCount", "linkedNodeIds"));
			set(
				"addedChainCount",
				countFrom(raw, "addedChainCount", "addedChainIds"),
			);
			set(
				"addedCrossEdgeCount",
				countFrom(raw, "addedCrossEdgeCount", "addedCrossEdgeIds"),
			);
			set("violationCount", countFrom(raw, "violationCount", "violations"));
			break;
		}
		case "drill_precompile": {
			set("attempted", nonNegInt(raw.attempted));
			set("acceptedCount", countFrom(raw, "acceptedCount", "accepted"));
			set("rejectedCount", countFrom(raw, "rejectedCount", "rejected"));
			set("appendedCount", nonNegInt(raw.appendedCount));
			break;
		}
		case "reconcile_epistemic": {
			set("chatsScanned", nonNegInt(raw.chatsScanned));
			set("appendedEvents", nonNegInt(raw.appendedEvents));
			set("appendedErrors", nonNegInt(raw.appendedErrors));
			break;
		}
		case "migrate_v1": {
			set("totalNodeLines", nonNegInt(raw.totalNodeLines));
			set("upgradedNodeLines", nonNegInt(raw.upgradedNodeLines));
			set(
				"pendingEnrichmentNodeCount",
				countFrom(
					raw,
					"pendingEnrichmentNodeCount",
					"pendingEnrichmentNodeIds",
				),
			);
			set(
				"flashcardCandidatesFound",
				nonNegInt(raw.flashcardCandidatesFound),
			);
			set("importedFlashcardEvents", nonNegInt(raw.importedFlashcardEvents));
			set(
				"importedNodeCount",
				countFrom(raw, "importedNodeCount", "importedNodeIds"),
			);
			break;
		}
	}

	return fitSummaryToBytes(out, MAINTENANCE_SUMMARY_MAX_BYTES);
}

export function sanitizeLastRuns(
	raw: unknown,
): Partial<Record<MaintenanceTaskKind, MaintenanceLastRunEntry>> {
	const lastRuns: Partial<Record<MaintenanceTaskKind, MaintenanceLastRunEntry>> =
		{};
	if (!isRecord(raw)) return lastRuns;
	for (const kind of MAINTENANCE_TASK_KINDS) {
		const value = raw[kind];
		if (!isRecord(value)) continue;
		if (typeof value.at !== "string" || typeof value.ok !== "boolean") {
			continue;
		}
		const entry: MaintenanceLastRunEntry = {
			at: value.at,
			ok: value.ok,
		};
		if (value.summary !== undefined) {
			const summary = summarizeMaintenanceResult(kind, value.summary);
			if (Object.keys(summary).length > 0) entry.summary = summary;
		}
		if (typeof value.error === "string") {
			entry.error = truncateUtf8Bytes(
				value.error,
				MAINTENANCE_ERROR_MAX_BYTES,
			);
		}
		lastRuns[kind] = entry;
	}
	return lastRuns;
}

export function normalizeMaintenanceState(
	raw: unknown,
): PersistedMaintenanceState {
	const record = isRecord(raw) ? raw : {};
	const config = sanitizeConfig(record.config, DEFAULT_MAINTENANCE_CONFIG);
	const lastRuns = sanitizeLastRuns(record.lastRuns);
	const lastNightRunDate =
		typeof record.lastNightRunDate === "string" &&
		record.lastNightRunDate.length > 0
			? record.lastNightRunDate
			: undefined;
	return {
		version: MAINTENANCE_STATE_VERSION,
		config,
		lastRuns,
		...(lastNightRunDate ? { lastNightRunDate } : {}),
	};
}

export function serializeMaintenanceState(
	state:
		| PersistedMaintenanceState
		| Omit<PersistedMaintenanceState, "version">,
): string {
	return `${JSON.stringify(normalizeMaintenanceState(state), null, "\t")}\n`;
}

export class MaintenanceStateMigrationError extends Error {
	readonly reasons: string[];

	constructor(reasons: string[]) {
		super(reasons.join("; "));
		this.name = "MaintenanceStateMigrationError";
		this.reasons = reasons;
	}
}

function decodeUtf8Strict(bytes: Buffer): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new MaintenanceStateMigrationError([
			"maintenance state is not valid UTF-8",
		]);
	}
}

function readRegularFileBytes(filePath: string): Buffer {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(filePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		throw new MaintenanceStateMigrationError([
			code === "ENOENT"
				? "maintenance state file is missing"
				: "maintenance state file cannot be inspected",
		]);
	}
	if (!stat.isFile()) {
		throw new MaintenanceStateMigrationError([
			"maintenance state path is not a regular file",
		]);
	}
	try {
		return fs.readFileSync(filePath);
	} catch {
		throw new MaintenanceStateMigrationError([
			"maintenance state file cannot be read",
		]);
	}
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "null";
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`;
	}
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries
		.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
		.join(",")}}`;
}

function assertBytesUnchanged(
	filePath: string,
	expected: Buffer,
	reason: string,
): void {
	let current: Buffer;
	try {
		current = readRegularFileBytes(filePath);
	} catch {
		throw new MaintenanceStateMigrationError([reason]);
	}
	if (!current.equals(expected)) {
		throw new MaintenanceStateMigrationError([reason]);
	}
}

function writeUniqueBackup(filePath: string, bytes: Buffer): string {
	const dir = path.dirname(filePath);
	const base = path.basename(filePath);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	for (let attempt = 0; attempt < 32; attempt++) {
		const suffix = randomBytes(6).toString("hex");
		const backupPath = path.join(
			dir,
			`${base}.maintenance-migrate-${stamp}-${process.pid}-${suffix}.bak`,
		);
		let fd: number;
		try {
			fd = fs.openSync(
				backupPath,
				fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
				0o600,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw new MaintenanceStateMigrationError([
				"could not create a unique maintenance state backup",
			]);
		}
		try {
			fs.writeFileSync(fd, bytes);
			fs.fsyncSync(fd);
		} catch {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore close failure after a failed write
			}
			try {
				fs.unlinkSync(backupPath);
			} catch {
				// ignore cleanup failure
			}
			throw new MaintenanceStateMigrationError([
				"could not write the maintenance state backup",
			]);
		}
		fs.closeSync(fd);
		return backupPath;
	}
	throw new MaintenanceStateMigrationError([
		"could not allocate a unique maintenance state backup name",
	]);
}

function verifyBackup(backupPath: string, original: Buffer): void {
	let bytes: Buffer;
	try {
		bytes = fs.readFileSync(backupPath);
	} catch {
		throw new MaintenanceStateMigrationError([
			"maintenance state backup could not be verified",
		]);
	}
	if (!bytes.equals(original)) {
		throw new MaintenanceStateMigrationError([
			"maintenance state backup does not match the original file",
		]);
	}
}

function validateBoundedState(value: unknown): string[] {
	const reasons: string[] = [];
	if (!isRecord(value)) return ["maintenance state must be a JSON object"];
	if (value.version !== MAINTENANCE_STATE_VERSION) {
		reasons.push("maintenance state version must be 2");
	}
	const allowedRoot = new Set([
		"version",
		"config",
		"lastRuns",
		"lastNightRunDate",
	]);
	for (const key of Object.keys(value)) {
		if (!allowedRoot.has(key)) reasons.push(`unexpected root field: ${key}`);
	}
	if (!isRecord(value.config)) reasons.push("config must be an object");
	if (!isRecord(value.lastRuns)) {
		reasons.push("lastRuns must be an object");
	} else {
		for (const key of Object.keys(value.lastRuns)) {
			if (!isKnownMaintenanceTaskKind(key)) {
				reasons.push(`unexpected task key: ${key}`);
				continue;
			}
			const entry = value.lastRuns[key];
			if (!isRecord(entry)) continue;
			if (entry.summary !== undefined) {
				if (!isRecord(entry.summary)) {
					reasons.push("summary must be an object");
				} else if (
					Buffer.byteLength(JSON.stringify(entry.summary), "utf8") >
					MAINTENANCE_SUMMARY_MAX_BYTES
				) {
					reasons.push("summary exceeds 2KiB");
				}
			}
			if (
				typeof entry.error === "string" &&
				Buffer.byteLength(entry.error, "utf8") > MAINTENANCE_ERROR_MAX_BYTES
			) {
				reasons.push("error exceeds 1KiB");
			}
		}
	}
	return reasons;
}

function verifyPersistedStateFile(
	filePath: string,
	expected: PersistedMaintenanceState,
): void {
	const bytes = readRegularFileBytes(filePath);
	const text = decodeUtf8Strict(bytes);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new MaintenanceStateMigrationError([
			"migrated maintenance state is not valid JSON",
		]);
	}
	const reasons = validateBoundedState(parsed);
	if (reasons.length > 0) {
		throw new MaintenanceStateMigrationError([
			"migrated maintenance state failed verification",
			...reasons.slice(0, 3),
		]);
	}
	if (stableStringify(parsed) !== stableStringify(expected)) {
		throw new MaintenanceStateMigrationError([
			"migrated maintenance state does not match expected fields",
		]);
	}
}

export interface MaintenanceStateMigrationPlan {
	filePath: string;
	originalBytes: Buffer;
	originalMode: number;
	originalVersion: number | null;
	state: PersistedMaintenanceState;
	nextText: string;
	needsMigration: boolean;
	removedTaskKeyCount: number;
}

function readStatePlan(filePath: string): MaintenanceStateMigrationPlan {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(filePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		throw new MaintenanceStateMigrationError([
			code === "ENOENT"
				? "maintenance state file is missing"
				: "maintenance state file cannot be inspected",
		]);
	}
	if (!stat.isFile()) {
		throw new MaintenanceStateMigrationError([
			"maintenance state path is not a regular file",
		]);
	}
	const originalBytes = readRegularFileBytes(filePath);
	const text = decodeUtf8Strict(originalBytes);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new MaintenanceStateMigrationError([
			"maintenance state is not valid JSON",
		]);
	}
	if (!isRecord(parsed)) {
		throw new MaintenanceStateMigrationError([
			"maintenance state must be a JSON object",
		]);
	}
	const rawVersion = parsed.version;
	let originalVersion: number | null = null;
	if (rawVersion !== undefined) {
		if (
			typeof rawVersion !== "number" ||
			!Number.isInteger(rawVersion) ||
			rawVersion < 1
		) {
			throw new MaintenanceStateMigrationError([
				"maintenance state has an invalid version",
			]);
		}
		if (rawVersion > MAINTENANCE_STATE_VERSION) {
			throw new MaintenanceStateMigrationError([
				`maintenance state version ${rawVersion} is newer than supported version ${MAINTENANCE_STATE_VERSION}`,
			]);
		}
		originalVersion = rawVersion;
	}
	const state = normalizeMaintenanceState(parsed);
	const nextText = serializeMaintenanceState(state);
	const current =
		rawVersion === MAINTENANCE_STATE_VERSION &&
		stableStringify(parsed) === stableStringify(state);
	const originalTaskKeys = isRecord(parsed.lastRuns)
		? Object.keys(parsed.lastRuns).length
		: 0;
	const keptTaskKeys = Object.keys(state.lastRuns).length;
	return {
		filePath,
		originalBytes,
		originalMode: stat.mode & 0o777,
		originalVersion,
		state,
		nextText,
		needsMigration: !current,
		removedTaskKeyCount: Math.max(0, originalTaskKeys - keptTaskKeys),
	};
}

export interface MaintenanceStateMigrationDeps {
	/** Write the migrated file. Defaults to false (dry run). */
	apply?: boolean;
	/** Test seam fired after the original bytes are verified and before backup. */
	beforeBackup?: () => void;
	/** Test seam fired after backup verification and before final unchanged check + replace. */
	beforeWrite?: () => void;
}

export interface MaintenanceStateMigrationResult {
	status: "noop" | "would-migrate" | "migrated";
	filePath: string;
	migrated: boolean;
	originalVersion: number | null;
	version: 2;
	backupPath?: string;
	originalBytes: number;
	migratedBytes: number;
	removedTaskKeyCount: number;
	taskCount: number;
	state: PersistedMaintenanceState;
}

export function migrateMaintenanceStateFile(
	filePath: string,
	deps: MaintenanceStateMigrationDeps = {},
): MaintenanceStateMigrationResult {
	const plan = readStatePlan(filePath);
	const base = {
		filePath: plan.filePath,
		originalVersion: plan.originalVersion,
		version: MAINTENANCE_STATE_VERSION,
		originalBytes: plan.originalBytes.byteLength,
		migratedBytes: Buffer.byteLength(plan.nextText, "utf8"),
		removedTaskKeyCount: plan.removedTaskKeyCount,
		taskCount: Object.keys(plan.state.lastRuns).length,
		state: plan.state,
	};
	if (!plan.needsMigration) {
		return { ...base, status: "noop", migrated: false };
	}
	if (deps.apply !== true) {
		return { ...base, status: "would-migrate", migrated: false };
	}

	assertBytesUnchanged(
		plan.filePath,
		plan.originalBytes,
		"maintenance state changed before backup",
	);
	deps.beforeBackup?.();
	assertBytesUnchanged(
		plan.filePath,
		plan.originalBytes,
		"maintenance state changed before backup",
	);
	const backupPath = writeUniqueBackup(plan.filePath, plan.originalBytes);
	let replaceDone = false;
	try {
		verifyBackup(backupPath, plan.originalBytes);
		deps.beforeWrite?.();
		assertBytesUnchanged(
			plan.filePath,
			plan.originalBytes,
			"maintenance state changed before replacement",
		);
		writeFileAtomicSync(plan.filePath, plan.nextText, {
			mode: plan.originalMode,
		});
		replaceDone = true;
		verifyPersistedStateFile(plan.filePath, plan.state);
	} catch (error) {
		let restored = false;
		if (replaceDone) {
			try {
				writeFileAtomicSync(
					plan.filePath,
					plan.originalBytes.toString("utf8"),
					{ mode: plan.originalMode },
				);
				restored = true;
			} catch {
				// Keep the verified backup if automatic restoration fails.
			}
		}
		if (!replaceDone || restored) {
			try {
				fs.unlinkSync(backupPath);
			} catch {
				// The refusal stands even if the unapplied backup cannot be removed.
			}
		}
		if (error instanceof MaintenanceStateMigrationError) throw error;
		const detail = error instanceof Error ? error.message : "unknown error";
		throw new MaintenanceStateMigrationError([
			`failed to replace maintenance state (${detail})`,
		]);
	}

	return { ...base, status: "migrated", migrated: true, backupPath };
}

export interface LoadMaintenanceStateResult {
	state: PersistedMaintenanceState;
	missing: boolean;
	migrated: boolean;
	backupPath?: string;
}

/**
 * Loads state for the scheduler. A missing file yields defaults with no write;
 * an existing legacy/unbounded file is migrated once (with verified backup).
 * Existing unreadable/corrupt/newer files throw instead of being replaced by
 * defaults, so a later save cannot erase state that failed to load.
 */
export function loadMaintenanceStateFile(
	filePath: string,
	deps: MaintenanceStateMigrationDeps = { apply: true },
): LoadMaintenanceStateResult {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return {
				state: normalizeMaintenanceState({}),
				missing: true,
				migrated: false,
			};
		}
		throw new MaintenanceStateMigrationError([
			"maintenance state file cannot be inspected",
		]);
	}
	if (!stat.isFile()) {
		throw new MaintenanceStateMigrationError([
			"maintenance state path is not a regular file",
		]);
	}
	const result = migrateMaintenanceStateFile(filePath, {
		...deps,
		apply: deps.apply ?? true,
	});
	return {
		state: result.state,
		missing: false,
		migrated: result.migrated,
		...(result.backupPath ? { backupPath: result.backupPath } : {}),
	};
}
