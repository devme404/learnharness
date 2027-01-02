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

import { createHash } from "node:crypto";
import type { EpistemicTier } from "../../core/contracts/epistemic.ts";
import type {
	CompiledDrillItem,
	DrillGenerationKind,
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
	return `${nodeId}\0${prompt.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()}`;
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
				const sandboxStatus = runner.getSandboxStatus?.();
				if (sandboxStatus && !sandboxStatus.available) {
					rejected.push({
						drillId: raw.drillId,
						nodeId: raw.nodeId,
						reason: sandboxStatus.reason
							? `verifier_sandbox_unavailable: ${sandboxStatus.reason}`
							: "verifier_sandbox_unavailable",
					});
					continue;
				}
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


// ─── Reusable drill generation (deterministic scaffold + model prompt) ──────

export const DRILL_GENERATION_KINDS: ReadonlyArray<DrillGenerationKind> = [
	"recall",
	"discrimination",
	"application",
	"transfer",
];

function uniqueStrings(values: ReadonlyArray<string | undefined>): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const value of values) {
		if (typeof value !== "string") continue;
		const trimmed = value.trim();
		if (!trimmed) continue;
		const key = trimmed.normalize("NFKC").toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
	}
	return out;
}

function buildDeterministicPrompt(
	target: DrillCompilationTarget,
	kind: DrillGenerationKind,
	conditions: ReadonlyArray<string>,
): string {
	const conditionClause =
		conditions.length > 0
			? ` Applicability conditions: ${conditions.join(", ")}.`
			: " State any assumptions or applicability conditions that matter.";
	switch (kind) {
		case "discrimination":
			return `Distinguish "${target.name}" from a plausible confusable claim. State the correct proposition and the boundary that separates them.${conditionClause}`;
		case "application":
			return `Apply "${target.name}" to a concrete example. Explain what follows and why.${conditionClause}`;
		case "transfer":
			return `Transfer "${target.name}" to a different domain or representation while preserving the underlying reasoning.${conditionClause}`;
		case "recall":
		default:
			return `Recall and explain "${target.name}" in your own words.${conditionClause}`;
	}
}

/**
 * Builds deterministic, mode-diverse Q6 drill candidates for one target.
 * Stable ids and prompts make repeated precompiles deduplicate cleanly through
 * `compileMicroDrillsBatch`'s id + normalized-prompt gates.
 */
export function buildDeterministicDrillCandidates(
	target: DrillCompilationTarget,
): DrillCandidate[] {
	const concepts = uniqueStrings([target.name, target.statement]);
	const conditions = uniqueStrings(target.regime ?? []);
	const seenIds = new Set<string>();
	const seenPrompts = new Set<string>();
	const out: DrillCandidate[] = [];
	for (const kind of DRILL_GENERATION_KINDS) {
		const prompt = buildDeterministicPrompt(target, kind, conditions);
		const hash = createHash("sha256")
			.update(`${target.nodeId}:${target.statement}:${kind}`)
			.digest("hex")
			.slice(0, 8);
		const drillId = `q6_${target.nodeId}_${kind}_${hash}`;
		const promptKey = normalizePromptKey(target.nodeId, prompt);
		if (seenIds.has(drillId) || seenPrompts.has(promptKey)) continue;
		seenIds.add(drillId);
		seenPrompts.add(promptKey);
		out.push({
			drill: {
				drillId,
				nodeId: target.nodeId,
				...(target.courseId ? { courseId: target.courseId } : {}),
				questionType: "Q6",
				drillKind: kind,
				prompt,
				correctAnswer: target.statement,
				concepts,
				conditions,
				rubric: `Demonstrates ${target.name}: ${target.statement}${conditions.length > 0 ? ` under ${conditions.join(", ")}` : ""}. Accept semantically equivalent answers in any language.`,
				expectedTimeLimitMs: 15_000,
				tier: target.tier ?? 1,
				verifiedBy: "manual",
				...(target.repTags && target.repTags.length > 0 ? { repTag: target.repTags[0] } : {}),
				...(target.seed !== undefined ? { seed: target.seed } : {}),
			},
		});
	}
	return out;
}

/**
 * Prompt for the configured strong model to generate discrimination,
 * application, and transfer drills with concepts/conditions and a rubric.
 */
export function buildStrongDrillGenerationPrompt(
	target: DrillCompilationTarget,
): { systemPrompt: string; prompt: string } {
	const systemPrompt = [
		"You generate verified Q6 micro-drills for offline practice and semantic grading.",
		"Return raw JSON array only, no prose or markdown.",
		"Generate exactly one discrimination drill, one application drill, and one transfer drill for the target.",
		"Each drill must be distinct (no duplicate prompts or duplicate drillKind) and include concepts and applicability conditions.",
		"Prefer free-text prompts that require explaining or applying the concept; semantic grading accepts equivalent answers in any language.",
		"If a drill is fixed-option, every option needs a short stable id and correctAnswer must be exactly one option id.",
		'Shape: [{"drill":{"drillId":string,"nodeId":string,"courseId"?:string,"questionType":"Q6","drillKind":"discrimination"|"application"|"transfer","prompt":string,"correctAnswer":string,"concepts":string[],"conditions":string[],"rubric":string,"expectedTimeLimitMs":number,"verifiedBy":"rubric_adversarial"}}]',
	].join(" ");
	return {
		systemPrompt,
		prompt: JSON.stringify(
			{
				target: {
					nodeId: target.nodeId,
					courseId: target.courseId,
					name: target.name,
					statement: target.statement,
					regime: target.regime ?? [],
					corePolarity: target.corePolarity,
					repTags: target.repTags ?? [],
				},
			},
			null,
			2,
		),
	};
}

export function normalizeGeneratedDrillCandidates(
	rawCandidates: unknown,
	target: DrillCompilationTarget,
): DrillCandidate[] {
	if (!Array.isArray(rawCandidates)) return [];
	const fallbackConcepts = uniqueStrings([target.name, target.statement]);
	const fallbackConditions = uniqueStrings(target.regime ?? []);
	return rawCandidates.map((entry) => {
		if (
			typeof entry !== "object" ||
			entry === null ||
			Array.isArray(entry) ||
			typeof (entry as { drill?: unknown }).drill !== "object" ||
			(entry as { drill?: unknown }).drill === null ||
			Array.isArray((entry as { drill?: unknown }).drill)
		) {
			return entry as DrillCandidate;
		}
		const candidate = entry as DrillCandidate;
		const rawDrill = candidate.drill as unknown as Record<string, unknown>;
		const concepts = Array.isArray(rawDrill.concepts)
			? uniqueStrings(rawDrill.concepts.filter((x): x is string => typeof x === "string"))
			: [];
		const conditions = Array.isArray(rawDrill.conditions)
			? uniqueStrings(rawDrill.conditions.filter((x): x is string => typeof x === "string"))
			: [];
		return {
			...candidate,
			drill: {
				...candidate.drill,
				nodeId:
					typeof rawDrill.nodeId === "string" && rawDrill.nodeId.trim()
						? rawDrill.nodeId
						: target.nodeId,
				...(typeof rawDrill.courseId === "string" && rawDrill.courseId.trim()
					? { courseId: rawDrill.courseId }
					: target.courseId
						? { courseId: target.courseId }
						: {}),
				questionType:
					typeof rawDrill.questionType === "string" && rawDrill.questionType.trim()
						? rawDrill.questionType
						: "Q6",
				concepts: concepts.length > 0 ? concepts : fallbackConcepts,
				conditions: conditions.length > 0 ? conditions : fallbackConditions,
				verifiedBy:
					rawDrill.verifiedBy === "sympy" ||
					rawDrill.verifiedBy === "unit_test" ||
					rawDrill.verifiedBy === "rubric_adversarial" ||
					rawDrill.verifiedBy === "manual"
						? rawDrill.verifiedBy
						: "rubric_adversarial",
			},
		};
	});
}
