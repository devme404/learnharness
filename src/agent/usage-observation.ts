/**
 * Shadow usage observation for the real conversation request path.
 *
 * Default off: `LH_USAGE_OBSERVATION=1` enables a local append-only JSONL
 * record of safe numeric request observations. Records carry no message text,
 * tool arguments/results, chat/user ids, paths or credentials. The observation
 * is side-channel only: it never changes the provider request, request cycle,
 * persisted turn usage, compaction or learning state.
 *
 * Each actual model request gets a stable request id derived from the turn
 * anchor plus a per-run request index; duplicate writes of the same id are
 * ignored. Missing provider fields stay null, never zero.
 */
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { ANTIGRAVITY_PROVIDER } from "./antigravity/constants.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { NATIVE_SUBSCRIPTIONS } from "../core/contracts/subscriptions.ts";
import { calibrateRequestFootprint, type RequestFootprint } from "../core/request-footprint.ts";

export type ObservationRole = "prober" | "teacher" | "practice" | "code_defense" | "free_explore";
export type ObservationChannel = "api" | "subscription" | "claude_code" | "acp" | "custom";

/** Max bytes in the local observation JSONL before recording stops. */
export const usageObservationCap = { current: 20 * 1024 * 1024 };
/** Test seam: redirect the local output directory. */
export const usageObservationDir = { current: path.join(PATHS.debug, "usage-observation") };

const writtenRequestIds = new Set<string>();

export function usageObservationEnabled(): boolean {
	return process.env.LH_USAGE_OBSERVATION === "1";
}

export function observationChannel(provider: string): ObservationChannel {
	if (provider === ANTIGRAVITY_PROVIDER) return "acp";
	if (provider === CLAUDE_CODE_PROVIDER) return "claude_code";
	if (provider === CUSTOM_PROVIDER.id) return "custom";
	if (provider === "chatgpt" || NATIVE_SUBSCRIPTIONS.some((entry) => entry.logicalId === provider || entry.providerId === provider)) return "subscription";
	return "api";
}

const finiteNonNegative = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

export interface ObservedUsage {
	inputTokens: number | null;
	outputTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
	cacheWrite1hTokens: number | null;
	reasoningTokens: number | null;
	imageOutputTokens: number | null;
	totalTokens: number | null;
	reportedCostTotal: number | null;
	reportedCostFromProvider: boolean | null;
}

const EMPTY_USAGE: ObservedUsage = {
	inputTokens: null,
	outputTokens: null,
	cacheReadTokens: null,
	cacheWriteTokens: null,
	cacheWrite1hTokens: null,
	reasoningTokens: null,
	imageOutputTokens: null,
	totalTokens: null,
	reportedCostTotal: null,
	reportedCostFromProvider: null,
};

/** Normalize Pi's usage object while preserving absent/invalid fields as null. */
export function normalizeObservedUsage(raw: unknown): ObservedUsage {
	if (!raw || typeof raw !== "object") return { ...EMPTY_USAGE };
	const value = raw as Record<string, unknown>;
	const cost = value.cost && typeof value.cost === "object" ? value.cost as Record<string, unknown> : undefined;
	return {
		inputTokens: finiteNonNegative(value.input),
		outputTokens: finiteNonNegative(value.output),
		cacheReadTokens: finiteNonNegative(value.cacheRead),
		cacheWriteTokens: finiteNonNegative(value.cacheWrite),
		cacheWrite1hTokens: finiteNonNegative(value.cacheWrite1h),
		reasoningTokens: finiteNonNegative(value.reasoning),
		imageOutputTokens: finiteNonNegative(value.imageOutput),
		totalTokens: finiteNonNegative(value.totalTokens),
		reportedCostTotal: finiteNonNegative(cost?.total),
		reportedCostFromProvider: typeof cost?.totalFromProvider === "boolean" ? cost.totalFromProvider : null,
	};
}

/** Flatten a footprint into numeric-only fields (no text, ids or labels). */
export function footprintNumbers(footprint: RequestFootprint): Record<string, number> {
	const out: Record<string, number> = {
		totalChars: footprint.total.chars,
		totalEstimatedImageChars: footprint.total.estimatedImageChars,
		totalEstimatedChars: footprint.total.estimatedChars,
		totalEstimatedTokens: footprint.total.estimatedTokens,
		imageCount: footprint.images.count,
		imageEstimatedChars: footprint.images.estimatedChars,
		imageEstimatedTokens: footprint.images.estimatedTokens,
		unknownRoles: footprint.unclassified.unknownRoles,
		unknownContentBlocks: footprint.unclassified.unknownContentBlocks,
		unknownSystemBlocks: footprint.unclassified.unknownSystemBlocks,
	};
	for (const category of ["system", "tools", "history", "currentInput", "toolResults", "side", "scope", "evidence"] as const) {
		out[`${category}Chars`] = footprint[category].chars;
		out[`${category}Tokens`] = footprint[category].estimatedTokens;
	}
	for (const kind of ["chinese", "english", "formula", "code", "whitespace", "other", "total"] as const) {
		out[`chars_${kind}`] = footprint.characters[kind];
	}
	return out;
}

export interface BeginObservation {
	role: ObservationRole;
	model: string;
	provider: string;
	footprint: RequestFootprint;
	/** Existing pre-footprint heuristic estimate for the same actual request. */
	legacyEstimateTokens?: number | null;
}

export interface FinishObservation {
	status: string;
	usage?: unknown;
	usageAvailable?: boolean;
	/** Explicit reason the provider usage cannot calibrate this request window
	 *  (for example ACP aggregate usage that cannot be reliably paired). */
	uncalibratedReason?: string;
	message?: { stopReason?: string; content?: readonly { type?: string }[] };
}

/** Opaque handle for one started request; avoids FIFO pairing of responses. */
export interface ObservationToken {
	readonly requestId: string;
}

export interface RequestObserver {
	begin(input: BeginObservation): ObservationToken | null;
	finish(input: FinishObservation, token?: ObservationToken): void;
	finishPending(reason?: string): void;
}

interface PendingObservation {
	requestId: string;
	sequence: number;
	role: ObservationRole;
	model: string;
	provider: string;
	channel: ObservationChannel;
	startedAt: number;
	cpuStart: ReturnType<typeof process.cpuUsage> | null;
	ioStart: { fsRead: number; fsWrite: number } | null;
	footprint: RequestFootprint;
	legacyEstimateTokens: number | null;
}

function cpuSnapshot(): ReturnType<typeof process.cpuUsage> | null {
	try { return process.cpuUsage(); } catch { return null; }
}

function ioSnapshot(): { fsRead: number; fsWrite: number } | null {
	try {
		const usage = process.resourceUsage();
		return { fsRead: usage.fsRead, fsWrite: usage.fsWrite };
	} catch {
		return null;
	}
}

function writeObservation(record: Record<string, unknown>): void {
	try {
		const requestId = record.requestId;
		if (typeof requestId !== "string" || writtenRequestIds.has(requestId)) return;
		const file = path.join(/* turbopackIgnore: true */ usageObservationDir.current, "requests.jsonl");
		const line = `${JSON.stringify(record)}\n`;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const before = fs.existsSync(file) ? fs.statSync(file).size : 0;
		if (before >= usageObservationCap.current) return;
		fs.appendFileSync(file, line, "utf-8");
		writtenRequestIds.add(requestId);
	} catch {
		// Shadow observation must never affect the request or turn.
	}
}

/** Per-agent-run observer. Returns undefined when the switch is off. */
export function createRequestObserver(anchor?: string): RequestObserver | undefined {
	if (!usageObservationEnabled()) return undefined;
	const runAnchor = anchor || randomUUID();
	const pending = new Map<string, PendingObservation>();
	let sequence = 0;

	const finalize = (entry: PendingObservation, finish: FinishObservation) => {
		try {
			const endedAt = performance.now();
			const cpuEnd = cpuSnapshot();
			const ioEnd = ioSnapshot();
			const uncalibratedReason = typeof finish.uncalibratedReason === "string" && finish.uncalibratedReason.length > 0
				? finish.uncalibratedReason : null;
			const usageMissing = finish.usageAvailable === false || uncalibratedReason !== null;
			const usage = usageMissing ? { ...EMPTY_USAGE } : normalizeObservedUsage(finish.usage);
			const measuredCalibration = calibrateRequestFootprint(
				entry.footprint,
				usageMissing ? null : usage as {
					inputTokens?: number;
					outputTokens?: number;
					cacheReadTokens?: number;
					cacheWriteTokens?: number;
					totalTokens?: number;
				},
			);
			const calibration = uncalibratedReason
				? { ...measuredCalibration, missing: [uncalibratedReason] }
				: measuredCalibration;
			const estimatedPromptTokens = entry.footprint.total.estimatedTokens;
			const actualPromptTokens = calibration.actualPromptTokens;
			const legacyEstimatedPromptTokens = entry.legacyEstimateTokens;
			const legacySignedErrorTokens = legacyEstimatedPromptTokens !== null && actualPromptTokens !== null
				? legacyEstimatedPromptTokens - actualPromptTokens : null;
			const legacySignedRelativeError = legacySignedErrorTokens !== null && actualPromptTokens !== null && actualPromptTokens > 0
				? legacySignedErrorTokens / actualPromptTokens : null;
			const breakdown = footprintNumbers(entry.footprint);
			const cpuUserMs = cpuEnd && entry.cpuStart ? Math.max(0, (cpuEnd.user - entry.cpuStart.user) / 1000) : null;
			const cpuSystemMs = cpuEnd && entry.cpuStart ? Math.max(0, (cpuEnd.system - entry.cpuStart.system) / 1000) : null;
			const ioRead = ioEnd && entry.ioStart ? Math.max(0, ioEnd.fsRead - entry.ioStart.fsRead) : null;
			const ioWrite = ioEnd && entry.ioStart ? Math.max(0, ioEnd.fsWrite - entry.ioStart.fsWrite) : null;
			const toolCalls = finish.message?.content?.filter((block) => block.type === "toolCall").length ?? null;
			const status = typeof finish.status === "string" && /^[a-zA-Z_]+$/.test(finish.status) ? finish.status : "unknown";
			const record: Record<string, unknown> = {
				v: 1,
				requestId: entry.requestId,
				role: entry.role,
				model: entry.model,
				provider: entry.provider,
				channel: entry.channel,
				status,
				sequence: entry.sequence,
				toolCalls,
				usage,
				usageMissing,
				...(uncalibratedReason ? { calibrationUnavailable: uncalibratedReason } : {}),
				footprint: breakdown,
				estimatedPromptTokens,
				shadowEstimatedPromptTokens: estimatedPromptTokens,
				legacyEstimatedPromptTokens,
				actualPromptTokens,
				legacySignedErrorTokens,
				legacySignedRelativeError,
				calibration: {
					signedErrorTokens: calibration.signedErrorTokens,
					absoluteErrorTokens: calibration.absoluteErrorTokens,
					signedRelativeError: calibration.signedRelativeError,
					absoluteRelativeError: calibration.absoluteRelativeError,
					perCategoryMeasured: calibration.perCategoryMeasured,
					missing: calibration.missing,
				},
				latencyMs: Math.max(0, endedAt - entry.startedAt),
				cpuUserMs,
				cpuSystemMs,
				ioRead,
				ioWrite,
			};
			writeObservation(record);
		} catch {
			// Shadow observation must never affect the request or turn.
		}
	};

	return {
		begin(input) {
			try {
				sequence += 1;
				const requestId = `${runAnchor}:${sequence}`;
				pending.set(requestId, {
					requestId,
					sequence,
					role: input.role,
					model: input.model,
					provider: input.provider,
					channel: observationChannel(input.provider),
					startedAt: performance.now(),
					cpuStart: cpuSnapshot(),
					ioStart: ioSnapshot(),
					footprint: input.footprint,
					legacyEstimateTokens: finiteNonNegative(input.legacyEstimateTokens),
				});
				return { requestId };
			} catch {
				return null;
			}
		},
		finish(input, token) {
			try {
				// Exact token pairing only. Without a token, pair only when a
				// single request is unambiguously pending; never FIFO-guess.
				let entry: PendingObservation | undefined;
				if (token) {
					entry = pending.get(token.requestId);
					if (entry) pending.delete(token.requestId);
				} else if (pending.size === 1) {
					entry = pending.values().next().value;
					if (entry) pending.delete(entry.requestId);
				}
				if (!entry) return;
				finalize(entry, input);
			} catch {
				// Shadow observation must never affect the request or turn.
			}
		},
		finishPending(reason) {
			try {
				const entries = [...pending.values()];
				pending.clear();
				const uncalibratedReason = typeof reason === "string" && reason.length > 0 ? reason : undefined;
				for (const entry of entries) {
					finalize(entry, uncalibratedReason
						? { status: "uncalibrated", usageAvailable: false, uncalibratedReason }
						: { status: "no_response", usageAvailable: false });
				}
			} catch {
				// Shadow observation must never affect the request or turn.
			}
		},
	};
}
