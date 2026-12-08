/**
 * Offline Q6 micro-drill compiler & adversarial verifier
 * (Cognitive Harness 2.0, §1.2, §6.1, §7.1).
 *
 * Generates candidate micro-drills via an injected `generateFn`, gates
 * programmatic candidates (`sympy` / `unit_test`) through `LabRunnerPort.runLab`,
 * and persists only verified, deduplicated items into `DrillBankStore`.
 *
 * Hexagonal rule: `src/agent/**` never imports `src/server` or `src/store`.
 */

import type { EpistemicTier } from "../../core/contracts/epistemic.ts";
import type {
	CompiledDrillItem,
	DrillVerificationKind,
	LabExecutionResult,
	LabExecutionSpec,
} from "../../core/contracts/lab.ts";
import type { DrillBankStore, LabRunnerPort } from "../../core/ports.ts";

export interface DrillCompilationTarget {
	nodeId: string;
	courseId?: string;
	name: string;
	statement: string;
	regime?: string[];
	corePolarity?: string;
	repTags?: string[];
	tier?: EpistemicTier;
	seed?: number;
}

export interface DrillCandidate {
	drill: Omit<CompiledDrillItem, "createdAt"> & { createdAt?: string };
	/** Programmatic verifier (SymPy / Python / unit test) run via `LabRunnerPort`. */
	verificationSpec?: LabExecutionSpec;
}

export type DrillGenerateFn = (input: {
	target: DrillCompilationTarget;
	existingDrills: ReadonlyArray<CompiledDrillItem>;
	signal?: AbortSignal;
}) => Promise<ReadonlyArray<DrillCandidate>> | ReadonlyArray<DrillCandidate>;

export interface CompileMicroDrillsBatchInput {
	targets: ReadonlyArray<DrillCompilationTarget>;
	existingDrills?: ReadonlyArray<CompiledDrillItem>;
	generateFn: DrillGenerateFn;
	runner: LabRunnerPort;
	store: DrillBankStore;
	signal?: AbortSignal;
	nowIso?: () => string;
}

export interface RejectedDrillRecord {
	drillId?: string;
	nodeId: string;
	reason: string;
	labResult?: LabExecutionResult;
}

export interface CompileMicroDrillsBatchResult {
	attempted: number;
	accepted: CompiledDrillItem[];
	rejected: RejectedDrillRecord[];
	appendedCount: number;
}

const PROGRAMMATIC_KINDS: ReadonlySet<DrillVerificationKind> = new Set([
	"sympy",
	"unit_test",
]);

function normalizePromptKey(nodeId: string, prompt: string): string {
	return `${nodeId}\0${prompt.trim().replace(/\s+/g, " ").toLowerCase()}`;
}

function isAbortError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === "AbortError" ||
			(typeof DOMException !== "undefined" &&
				error instanceof DOMException &&
				error.name === "AbortError"))
	);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Compiles and verifies a batch of offline micro-drills (targeting Q6 fast drills)
 * and persists only verified items into `DrillBankStore`.
 */
export async function compileMicroDrillsBatch(
	input: CompileMicroDrillsBatchInput,
): Promise<CompileMicroDrillsBatchResult> {
	const { targets, generateFn, runner, store, signal } = input;
	if (signal?.aborted) {
		throw new DOMException("Drill compilation aborted", "AbortError");
	}

	const nowIso = input.nowIso ?? (() => new Date().toISOString());
	const baselineDrills = input.existingDrills ?? store.readDrills({ includeRetired: true });
	const seenIds = new Set<string>(baselineDrills.map((d) => d.drillId));
	const seenPrompts = new Set<string>(
		baselineDrills
			.filter((d) => d.retiredAt === undefined)
			.map((d) => normalizePromptKey(d.nodeId, d.prompt)),
	);

	const accepted: CompiledDrillItem[] = [];
	const rejected: RejectedDrillRecord[] = [];
	let attempted = 0;

	for (const target of targets) {
		if (signal?.aborted) {
			throw new DOMException("Drill compilation aborted", "AbortError");
		}
		const targetExisting = baselineDrills.filter((d) => d.nodeId === target.nodeId);

		let candidates: ReadonlyArray<DrillCandidate>;
		try {
			candidates = await generateFn({
				target,
				existingDrills: targetExisting,
				signal,
			});
		} catch (error) {
			if (isAbortError(error) || signal?.aborted) throw error;
			const message = error instanceof Error ? error.message : String(error);
			rejected.push({
				nodeId: target.nodeId,
				reason: `generation_error: ${message}`,
			});
			continue;
		}

		for (const candidate of candidates) {
			if (signal?.aborted) {
				throw new DOMException("Drill compilation aborted", "AbortError");
			}
			attempted++;

			const raw = candidate?.drill;
			if (
				!raw ||
				!isNonEmptyString(raw.drillId) ||
				!isNonEmptyString(raw.nodeId) ||
				!isNonEmptyString(raw.prompt) ||
				!isNonEmptyString(raw.questionType)
			) {
				rejected.push({
					drillId: raw?.drillId,
					nodeId: raw?.nodeId ?? target.nodeId,
					reason: "invalid_drill_shape",
				});
				continue;
			}

			const promptKey = normalizePromptKey(raw.nodeId, raw.prompt);
			if (seenIds.has(raw.drillId) || seenPrompts.has(promptKey)) {
				rejected.push({
					drillId: raw.drillId,
					nodeId: raw.nodeId,
					reason: "duplicate_drill",
				});
				continue;
			}

			if (candidate.verificationSpec) {
				let labResult: LabExecutionResult;
				try {
					labResult = await runner.runLab(candidate.verificationSpec, signal);
				} catch (error) {
					if (isAbortError(error) || signal?.aborted) throw error;
					const message = error instanceof Error ? error.message : String(error);
					rejected.push({
						drillId: raw.drillId,
						nodeId: raw.nodeId,
						reason: `verifier_execution_error: ${message}`,
					});
					continue;
				}
				const reportPassed = labResult.report ? labResult.report.passed : true;
				if (!labResult.ok || !reportPassed) {
					rejected.push({
						drillId: raw.drillId,
						nodeId: raw.nodeId,
						reason: "programmatic_verification_failed",
						labResult,
					});
					continue;
				}
			} else if (PROGRAMMATIC_KINDS.has(raw.verifiedBy)) {
				rejected.push({
					drillId: raw.drillId,
					nodeId: raw.nodeId,
					reason: "missing_programmatic_verifier",
				});
				continue;
			} else if (raw.verifiedBy === "rubric_adversarial") {
				if (!isNonEmptyString(raw.rubric)) {
					rejected.push({
						drillId: raw.drillId,
						nodeId: raw.nodeId,
						reason: "missing_rubric",
					});
					continue;
				}
			} else if (raw.verifiedBy !== "manual") {
				rejected.push({
					drillId: raw.drillId,
					nodeId: raw.nodeId,
					reason: "unverified_drill",
				});
				continue;
			}

			const item: CompiledDrillItem = {
				...raw,
				createdAt: raw.createdAt ?? nowIso(),
			};
			seenIds.add(item.drillId);
			seenPrompts.add(promptKey);
			accepted.push(item);
		}
	}

	const appendedCount = accepted.length > 0 ? store.appendDrills(accepted) : 0;
	return { attempted, accepted, rejected, appendedCount };
}
